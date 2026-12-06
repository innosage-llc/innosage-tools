import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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
        const Native = window.RTCPeerConnection;
        // Exercise the browser data channel without relying on CI egress or mDNS.
        window.__fixturePeers = [];
        window.RTCPeerConnection = class extends Native {
          constructor(configuration) {
            super(usePublicIce ? configuration : { iceServers: [] });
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
    }
    const button = (page, name) => page.getByRole('button', { name, exact: true });
    const qr = (page, name) => page.getByRole('img', { name, exact: true }).screenshot();
    const imageInput = (page, buffer) => page.getByLabel('导入二维码图片').setInputFiles({
      name: 'pairing.png', mimeType: 'image/png', buffer,
    });
    const pair = async () => {
      const offer = await qr(a, '配对二维码');
      const { data, width, height } = PNG.sync.read(offer);
      assert.match(jsQR(new Uint8ClampedArray(data), width, height)?.data ?? '', /^IS1\.o\./);
      await b.evaluate(data => {
        navigator.mediaDevices.getUserMedia = async () => {
          const image = new Image();
          image.src = `data:image/png;base64,${data}`;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = image.width;
          canvas.height = image.height;
          const context = canvas.getContext('2d');
          const stream = canvas.captureStream(10);
          const timer = setInterval(() => {
            if (stream.getTracks().every(track => track.readyState === 'ended')) clearInterval(timer);
            else context.drawImage(image, 0, 0);
          }, 100);
          return stream;
        };
      }, offer.toString('base64'));
      await button(b, '扫码连接').click();
      let response;
      try { response = await b.getByRole('img', { name: '回应二维码' }).screenshot({ timeout: 15_000 }); }
      catch (error) {
        console.error('Scanner result:', await b.getByRole('status').allTextContents());
        throw error;
      }
      assert.equal(await b.getByLabel('消息', { exact: true }).count(), 0, 'Showing an answer QR does not establish a session');
      await imageInput(a, response);
      try { await Promise.all(pages.map(page => page.getByText('已连接', { exact: true }).waitFor({ timeout: 24_000 }))); }
      catch (error) {
        for (const page of pages) console.error('Pairing result:', await page.getByRole('status').allTextContents(), await page.evaluate(() => window.__fixturePeers));
        throw error;
      }
    };
    await pair();
    for (const [from, to, text] of [[a, b, '你好\n👋'], [b, a, '收到，双向连接']]) {
      await from.getByLabel('消息', { exact: true }).fill(text);
      await button(from, '发送').click();
      await to.getByText(text, { exact: true }).waitFor();
      await from.getByText('已送达', { exact: true }).waitFor();
    }

    const bytes = Buffer.alloc(70_001, 0xfb);
    const select = (page, name) => page.getByLabel('选择文件').setInputFiles({
      name, mimeType: 'application/octet-stream', buffer: bytes,
    });
    await select(a, 'declined.bin');
    await button(b, '拒收').click();
    await a.getByText(/已拒收/).waitFor();
    assert.equal(await b.getByRole('link', { name: '保存文件' }).count(), 0);

    for (const [from, to] of [[a, b], [b, a]]) {
      await select(from, 'verified.bin');
      await button(to, '接收文件').click();
      const link = to.getByRole('link', { name: '保存文件' });
      const [download] = await Promise.all([to.waitForEvent('download'), link.click()]);
      assert.deepEqual(await readFile(await download.path()), bytes);
    }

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
      await button(page, '开始配对').click();
      await page.getByRole('img', { name: '配对二维码' }).waitFor();
    }
    await pair();
    await button(a, '断开连接').click();
    await b.getByText('对方已断开连接。').waitFor();
    console.log('PASS LAN Share two QR codes, bidirectional chat/files, consent and disconnect cleanup');
  } finally {
    await browser.close();
  }
}
