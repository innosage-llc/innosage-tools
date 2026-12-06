import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium, webkit } from 'playwright';

const url = process.argv[2] ?? 'http://127.0.0.1:3187/tools/lan-share';
const safari = process.argv.includes('--webkit');
const fixtureLocal = new URL(url).hostname === '127.0.0.1';
const aBrowser = await chromium.launch({ args: fixtureLocal ? [
  '--disable-features=WebRtcHideLocalIpsWithMdns', '--allow-loopback-in-peer-connection',
  '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
] : [] });
const bBrowser = safari ? await webkit.launch() : aBrowser;
const wire = [];
try {
  const a = await (await aBrowser.newContext()).newPage();
  const b = await (await bBrowser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage();
  for (const page of [a, b]) {
    page.setDefaultTimeout(20_000);
    page.on('websocket', socket => {
      if (!/\/room\/[a-f0-9]{64}$/.test(socket.url())) return;
      socket.on('framesent', event => wire.push(String(event.payload)));
      socket.on('framereceived', event => wire.push(String(event.payload)));
    });
  }
  const open = async (page, link, name) => {
    await page.goto("about:blank");
    await page.goto(link);
    if (fixtureLocal && !safari) {
      // Chromium's loopback ICE route in a tunneled local test needs synthetic media permission.
      await page.evaluate(async () => {
        if (!navigator.mediaDevices?.getUserMedia) return;
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach(track => track.stop());
      });
    }
    await page.getByRole('textbox', { name: /设备名称/ }).fill(name);
    await page.getByRole('button', { name: '开始发现' }).click();
    await page.waitForURL(/#[a-f0-9]{64}$/);
  };
  const click = (page, name) => page.getByRole('button', { name, exact: true }).click();
  await open(a, url, 'synthetic-A-recorder');
  const room = a.url();
  await open(b, url, 'synthetic-B-other-room');
  assert.notEqual(new URL(b.url()).hash, new URL(room).hash);
  assert.equal(await a.getByText('synthetic-B-other-room', { exact: true }).count(), 0);
  assert.equal(await b.getByText('synthetic-A-recorder', { exact: true }).count(), 0);
  await open(b, room, 'synthetic-B-recorder');
  try {
    await a.getByText('synthetic-B-recorder', { exact: true }).waitFor();
    await b.getByText('synthetic-A-recorder', { exact: true }).waitFor();
  } catch (error) {
    console.error('Discovery:', await a.getByRole('status').allTextContents(), await b.getByRole('status').allTextContents(), wire.map(frame => frame.length));
    throw error;
  }
  const third = await (await aBrowser.newContext()).newPage();
  await open(third, room, 'synthetic-C-third');
  await third.getByText('无法加入房间。请检查网络，或等房间空出位置。', { exact: true }).waitFor();
  await third.close();
  await click(a, '发起对话');
  assert.equal(await a.getByRole('textbox', { name: '消息', exact: true }).count(), 0);
  await click(b, '拒绝对话');
  await a.getByText('对方拒绝了对话请求。').waitFor();
  await click(a, '发起对话');
  await click(b, '同意对话');
  const text = 'LAN-Share synthetic hello 你好 👋';
  await a.getByRole('textbox', { name: '消息', exact: true }).fill(`${text}\n第二行`);
  await click(a, '发送');
  await b.getByText(`${text} 第二行`, { exact: true }).waitFor();
  await a.getByText('已送达', { exact: true }).waitFor();
  await b.getByRole('textbox', { name: '消息', exact: true }).fill('测试回复 ↩');
  await click(b, '发送');
  await a.getByText('测试回复 ↩', { exact: true }).waitFor();
  const bytes = Buffer.alloc(70_001, 0xfb);
  const select = (page, name) => page.getByLabel('要发送的文件').setInputFiles({ name, mimeType: 'application/octet-stream', buffer: bytes });
  await select(a, 'decline-test.bin');
  await click(b, '拒收');
  await a.getByText(/已拒收/).waitFor();
  assert.equal(await b.getByRole('link', { name: '保存文件' }).count(), 0);
  await select(b, 'native-test.bin');
  await click(a, '接收文件');
  await b.getByText(/文件已接收/).waitFor();
  const [download] = await Promise.all([a.waitForEvent('download'), a.getByRole('link', { name: '保存文件' }).click()]);
  assert.deepEqual(await readFile(await download.path()), bytes);
  assert.equal(download.suggestedFilename(), 'native-test.bin');
  await select(a, 'cancel-test.bin');
  await b.getByText('cancel-test.bin', { exact: true }).waitFor();
  await click(a, '取消传输');
  await b.getByText(/已取消/).waitFor();
  await click(b, '退出发现');
  await a.getByText(/对方已离开|直连已断开/).waitFor();
  assert.ok(wire.length >= 4);
  for (const marker of [text, 'native-test.bin', 'synthetic-A-recorder', 'v=0', new URL(room).hash.slice(1)]) {
    assert.ok(wire.every(frame => !frame.includes(marker)), 'Signal must contain no clear room secret, SDP or user content');
  }
  console.log(`PASS ${safari ? 'Chromium ↔ WebKit' : 'Chromium ↔ Chromium'}: room isolation, discovery, chat consent, text round trip, file refusal/download/cancel, signaling privacy`);
} finally {
  if (safari) await bBrowser.close();
  await aBrowser.close();
}
