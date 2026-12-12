import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';

export async function checkLanShare(origin, publicIce = false) {
  const browser = await chromium.launch(publicIce ? { channel: 'chrome' } : { args: [
    '--allow-loopback-in-peer-connection',
    '--disable-features=WebRtcHideLocalIpsWithMdns',
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
  ] });
  try {
    const pages = await Promise.all([browser.newPage(), browser.newPage({ viewport: { width: 390, height: 844 } })]);
    const [a, b] = pages;
    for (const page of pages) {
      await page.addInitScript(usePublicIce => {
        Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, writable: true, value: undefined });
        window.__screenLock = { held: 0 };
        Object.defineProperty(navigator, 'wakeLock', {
          value: {
            async request(type) {
              if (type !== 'screen') throw new Error('Unexpected lock type');
              const lock = new EventTarget();
              lock.released = false;
              lock.release = async () => {
                if (lock.released) return;
                lock.released = true;
                window.__screenLock.held--;
                lock.dispatchEvent(new Event('release'));
              };
              window.__screenLock.held++;
              return lock;
            },
          },
        });
        const Native = window.RTCPeerConnection;
        // Exercise the browser data channel without relying on CI egress or mDNS.
        window.__fixturePeers = [];
        window.RTCPeerConnection = class extends Native {
          constructor(configuration) {
            super(usePublicIce ? configuration : { iceServers: [] });
            window.__setConnectionState = state => {
              if (state) Object.defineProperty(this, 'connectionState', { configurable: true, value: state });
              else delete this.connectionState;
              this.dispatchEvent(new Event('connectionstatechange'));
            };
            const trace = { ice: [], candidates: [] };
            window.__fixturePeers.push(trace);
            this.oniceconnectionstatechange = () => trace.ice.push(this.iceConnectionState);
            this.onicecandidate = ({ candidate }) => {
              if (candidate) trace.candidates.push(`${candidate.type}/${candidate.protocol}`);
            };
          }
        };
      }, publicIce);
      if (!publicIce) {
        await page.goto(`${origin}/tools/`);
        // Chromium enables fixture loopback candidates after synthetic media consent.
        await page.evaluate(async () => {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          stream.getTracks().forEach(track => track.stop());
        });
      }
      await page.goto(`${origin}/tools/lan-share`);
      const start = page.getByRole('button', { name: '开始配对', exact: true });
      await start.waitFor();
      assert.equal(await page.evaluate(() => window.__fixturePeers.length), 0);
      await start.click();
    }
    const button = (page, name) => page.getByRole('button', { name, exact: true });
    const qr = (page, name) => page.getByRole('img', { name, exact: true }).screenshot();
    const imageInput = (page, buffer) => page.getByLabel('导入二维码图片').setInputFiles({
      name: 'pairing.png', mimeType: 'image/png', buffer,
    });
    const feedCamera = async (page, png, front = false) => {
      await page.evaluate(({ data, front }) => {
        navigator.mediaDevices.getUserMedia = async () => {
          const image = new Image();
          image.src = `data:image/png;base64,${data}`;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = front ? 1280 : image.width;
          canvas.height = front ? 720 : image.height;
          const context = canvas.getContext('2d');
          const stream = canvas.captureStream(10);
          const track = stream.getVideoTracks()[0];
          const settings = track.getSettings.bind(track);
          track.getSettings = () => ({ ...settings(), facingMode: front ? 'user' : 'environment' });
          const fadeIn = Date.now() + (front ? 700 : 0);
          const timer = setInterval(() => {
            if (stream.getTracks().every(track => track.readyState === 'ended')) clearInterval(timer);
            else if (Date.now() >= fadeIn) {
              context.setTransform(front ? -1 : 1, 0, 0, 1, front ? canvas.width : 0, 0);
              context.fillStyle = '#666';
              context.fillRect(0, 0, canvas.width, canvas.height);
              const size = front ? 250 : image.width;
              context.drawImage(image, (canvas.width - size) / 2, (canvas.height - size) / 2, size, size);
            }
          }, 100);
          return stream;
        };
      }, { data: png.toString('base64'), front });
    };
    const pair = async (cameraResponse) => {
      const offer = await qr(a, '配对二维码');
      const { data, width, height } = PNG.sync.read(offer);
      assert.match(jsQR(new Uint8ClampedArray(data), width, height)?.data ?? '', /^IS1\.o\./);
      await feedCamera(b, offer);
      await button(b, '扫码连接').click();
      let response;
      try { response = await b.getByRole('img', { name: '回应二维码' }).screenshot({ timeout: 15_000 }); }
      catch (error) {
        console.error('Scanner result:', await b.getByRole('status').allTextContents());
        throw error;
      }
      assert.equal(await b.getByLabel('消息', { exact: true }).count(), 0, 'Showing an answer QR does not establish a session');
      if (cameraResponse) {
        await feedCamera(a, response, true);
        await button(a, '扫码连接').click();
        await a.locator('video[aria-label="扫码相机"][style*="scaleX(-1)"]').waitFor();
      } else await imageInput(a, response);
      try { await Promise.all(pages.map(page => page.getByText('已连接', { exact: true }).waitFor({ timeout: 24_000 }))); }
      catch (error) {
        for (const page of pages) console.error('Pairing result:', await page.getByRole('status').allTextContents(), await page.evaluate(() => window.__fixturePeers));
        throw error;
      }
    };
    await pair(true);
    await Promise.all(pages.map(page => page.getByText(/屏幕常亮/).waitFor()));
    for (const [from, to, text] of [[a, b, '你好\n👋'], [b, a, '收到，双向连接']]) {
      await from.getByLabel('消息', { exact: true }).fill(text);
      await button(from, '发送').click();
      await to.getByText(text, { exact: true }).waitFor();
      await from.getByText('已送达', { exact: true }).waitFor();
    }

    const bytes = Buffer.alloc(70_001, 0xfb);
    const select = async (page, name) => {
      const input = page.getByLabel('选择文件').and(page.locator('input:enabled'));
      await input.waitFor({ state: 'attached' });
      await input.setInputFiles({ name, mimeType: 'application/octet-stream', buffer: bytes });
    };
    await select(a, 'declined.bin');
    await button(b, '拒收').click();
    await a.getByText(/已拒收/).waitFor();
    assert.equal(await b.getByRole('link', { name: '保存文件' }).count(), 0);

    for (const [from, to] of [[a, b], [b, a]]) {
      await select(from, 'verified.bin');
      await button(to, '接收文件').click();
      const link = to.getByRole('link', { name: '保存文件' }).last();
      const [download] = await Promise.all([to.waitForEvent('download'), link.click()]);
      assert.deepEqual(await readFile(await download.path()), bytes);
    }

    const fixture = new PNG({ width: 8, height: 8 });
    fixture.data.fill(255);
    const media = PNG.sync.write(fixture);
    const picture = b.getByRole('img', { name: 'sample.png' });
    await a.getByLabel('选择文件').and(a.locator('input:enabled')).setInputFiles({
      name: 'sample.png', mimeType: 'image/png', buffer: media,
    });
    await button(b, '接收文件').waitFor();
    assert.equal(await picture.count(), 0, 'No preview before consent');
    await a.getByLabel('消息', { exact: true }).fill('附件之后的文字');
    await button(a, '发送').click();
    await b.getByText('附件之后的文字', { exact: true }).waitFor();
    await button(b, '接收文件').click();
    await picture.waitFor();
    await b.waitForFunction(() => {
      const image = document.querySelector('img[alt="sample.png"]');
      return image?.naturalWidth === 8;
    });
    const timeline = await b.getByRole('list', { name: '聊天记录' }).innerText();
    assert.ok(timeline.indexOf('verified.bin') < timeline.indexOf('sample.png'));
    assert.ok(timeline.indexOf('sample.png') < timeline.indexOf('附件之后的文字'));
    console.log('PASS verified media preview, retained attachments and chronological chat');

    await a.evaluate(() => {
      window.__diskProof = { bytes: 0, firstWrite: 0, openedAt: 0, closed: false };
      window.showSaveFilePicker = async () => {
        await new Promise(resolve => { window.__chooseDestination = resolve; });
        const root = await navigator.storage.getDirectory();
        const handle = await root.getFileHandle('tablesend-e2e-disk.bin', { create: true });
        const writer = await handle.createWritable();
        window.__diskProof.openedAt = performance.now();
        return {
          createWritable: async () => ({
            async write(block) {
              if (!window.__diskProof.firstWrite) window.__diskProof.firstWrite = performance.now();
              await writer.write(block);
              window.__diskProof.bytes += block.byteLength;
            },
            async close() {
              await writer.close();
              window.__diskProof.closed = true;
              window.__diskProof.elapsed = performance.now() - window.__diskProof.openedAt;
            },
            abort: () => writer.abort(),
          }),
        };
      };
    });
    const largeBytes = 768 * 1024 + 67; // More than one receive window, including a partial final block.
    await b.waitForSelector('input[aria-label="选择文件"]:enabled', { state: 'attached' });
    await b.evaluate(size => {
      const input = document.querySelector('input[aria-label="选择文件"]');
      const contents = new Uint8Array(size).fill(0xfb);
      const files = new DataTransfer();
      files.items.add(new File([contents], 'disk.bin'));
      input.files = files.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, largeBytes);
    await button(a, '选择位置并接收').click();
    await a.waitForFunction(() => typeof window.__chooseDestination === 'function');
    await b.getByText(/等待接收确认/).last().waitFor();
    assert.equal(await a.evaluate(() => window.__diskProof.bytes), 0, 'no bytes before selecting a location');
    await Promise.all(pages.map(page => page.evaluate(() => window.__setConnectionState('disconnected'))));
    await Promise.all(pages.map(page => page.getByText('等待连接恢复…', { exact: true }).waitFor()));
    await a.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      window.__chooseDestination();
    });
    await a.waitForFunction(() => window.__diskProof.openedAt > 0);
    await b.getByText(/等待接收确认/).last().waitFor();
    assert.equal(await a.evaluate(() => window.__diskProof.bytes), 0, 'no bytes while the picker returns to a disconnected session');
    await Promise.all(pages.map(page => page.evaluate(() => window.__setConnectionState(null))));
    await Promise.all(pages.map(page => page.getByText('已连接', { exact: true }).waitFor()));
    await a.getByText(/MiB\/s|KiB\/s|B\/s/).first().waitFor();
    try {
      await a.getByText(/文件已接收并保存/).waitFor({ timeout: 55_000 });
    } catch (error) {
      console.error("Disk transfer snapshot:", await a.evaluate(() => window.__diskProof),
        await a.getByRole('region', { name: '收到文件' }).allTextContents(),
        await b.getByRole('region', { name: '发送文件' }).allTextContents());
      throw error;
    }
    const disk = await a.evaluate(async () => {
      const directory = await navigator.storage.getDirectory();
      const handle = await directory.getFileHandle('tablesend-e2e-disk.bin');
      const file = await handle.getFile();
      window.showSaveFilePicker = undefined;
      const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      const sha256 = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
      await directory.removeEntry(handle.name);
      return { ...window.__diskProof, size: file.size, sha256 };
    });
    assert.equal(disk.size, largeBytes);
    assert.equal(disk.bytes, largeBytes);
    assert.equal(disk.sha256, createHash('sha256').update(Buffer.alloc(largeBytes, 0xfb)).digest('hex'));
    assert.ok(disk.firstWrite >= disk.openedAt && disk.closed);
    console.log(`PASS preserved picker session, gated transfer until recovery and verified ${largeBytes} bytes; committed after ${Math.round(disk.elapsed)}ms`);

    await b.evaluate(() => {
      const slice = File.prototype.slice;
      File.prototype.slice = function (...args) {
        const chunk = slice.apply(this, args);
        if (this.name === 'pending.bin') {
          const read = chunk.arrayBuffer.bind(chunk);
          chunk.arrayBuffer = async () => {
            await new Promise(resolve => { window.__releaseFileRead = resolve; });
            return read();
          };
        }
        return chunk;
      };
    });
    await select(b, 'pending.bin');
    await button(a, '接收文件').click();
    await b.waitForFunction(() => typeof window.__releaseFileRead === 'function');
    await button(b, '断开连接').click();
    await Promise.all(pages.map(page => page.getByText(/文件传输已中断/).waitFor()));
    await b.evaluate(() => window.__releaseFileRead());
    for (const page of pages) {
      assert.equal(await page.getByRole('list', { name: '聊天记录' }).count(), 0);
      assert.equal(await page.getByRole('link', { name: '保存文件' }).count(), 0);
      await page.waitForFunction(() => window.__screenLock.held === 0);
      await button(page, '开始配对').click();
      await page.getByRole('img', { name: '配对二维码' }).waitFor();
    }
    await pair(false);
    await button(a, '断开连接').click();
    await b.getByText('对方已断开连接。').waitFor();
    console.log('PASS LAN Share front-camera preview and reflected response QR, chat, files and disconnect');
  } finally {
    await browser.close();
  }
}
