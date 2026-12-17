// SideSend LAN host pilot, readable source. Node stdlib only, no network downloads.
import { createHash } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { stdin, stdout } from 'node:process';
import { advertise } from './mdns.mjs';
import { createRoom, HOST, PORT } from './room.mjs';
import { validSdp } from './sidesend-sdp.mjs';

if (Number(process.versions.node.split('.')[0]) < 22) {
  console.error('需要 Node.js 22+。请到 https://nodejs.org/download 手动安装，再启动。');
  process.exit(1);
}
if (!stdin.isTTY) {
  console.error('请在终端交互运行。不会在后台开房。');
  process.exit(1);
}

const number = a => a.split('.').reduce((n, part) => n * 256 + Number(part), 0) >>> 0;
const v4 = a => /^(?:\d{1,3}\.){3}\d{1,3}$/.test(a ?? '') && a.split('.').every(s => +s < 256);
const privateIP = a => v4(a) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a);

const list = Object.entries(networkInterfaces()).filter(([name]) => !/^(?:awdl|llw|utun|tun|tap|wg|veth|docker|vmnet|vbox)|vpn|wireguard|tailscale/i.test(name)).flatMap(([name, addresses]) =>
  addresses.filter(x => x.family === 'IPv4' && !x.internal && privateIP(x.address) && v4(x.netmask) && !/^0\./.test(x.netmask))
    .map(x => ({ ...x, name })));
if (!list.length) {
  console.error('未找到私有 IPv4 网络。请连接同一可信局域网；此试验不会改用公网。');
  process.exit(1);
}
const rl = createInterface({ input: stdin, output: stdout });
console.log('SideSend · 桌边传 LAN 房主 v0.2.0（测试）');
console.log('只在已知的可信局域网开房。只能发现用户手动加入的设备。服务不会收发文件。');
console.log(list.map((x, i) => (i + 1) + ' · ' + x.name).join('\n'));
const selection = (await rl.question('选同网 Wi-Fi／网线编号，回车退出：')).trim();
if (!/^[1-9]\d*$/.test(selection) || !list[Number(selection)-1]) {
  rl.close();
  process.exit(0);
}
const link = list[Number(selection)-1];
const mask = number(link.netmask);
const prefix = number(link.address) & mask;
const sameSubnet = ip => privateIP(ip) && (number(ip) & mask) === prefix;
const life = 30 * 60 * 1000;
const room = createRoom({ sameSubnet, validateSdp: validSdp, life, note: alias => console.log('\n加入申请：' + alias + '（核对设备屏幕再允许）') });
let stop;
let deadline;
let tick;
let ending = false;
async function close(note) {
  if (ending) return;
  ending = true;
  clearInterval(tick);
  clearTimeout(deadline);
  room.close();
  await stop?.();
  rl.close();
  if (note) console.log(note);
}
process.on('SIGTERM', () => void close('房间已关闭。'));
process.on('SIGINT', () => void close('房间已关闭。'));
rl.on('SIGINT', () => void close('房间已关闭。'));
try {
  // Serve no payload during mDNS collision probes.
  stop = await advertise(link.address, { sameSubnet, onConflict: () => void close('本地名称冲突。房间已关闭。') });
  if (ending) { await stop?.(); process.exit(1); }
  await new Promise((resolve, reject) => room.server.listen({ host: link.address, port: PORT, exclusive: true }, resolve).once('error', reject));
  const fingerprint = createHash('sha256').update(room.publicKey).digest('hex').slice(0,16).toUpperCase().match(/.{4}/g).join(' ');
  console.log('房间已开 · ' + HOST);
  console.log('房间指纹：' + fingerprint + '（请与访客网页上的指纹逐组核对）');
  console.log('访客打开 InnoSage Tools → 桌边传 → 查找本地房间');
  console.log('输入 allow 设备代号、deny 设备代号、remove 设备代号。list 查看，quit 关房。');
  tick = setInterval(() => room.sweep(), 5000);
  deadline = setTimeout(() => void close('房间已到期。'), life);
  let read;
  while (!ending) {
    try { read = (await rl.question('桌边传 > ')).trim(); } catch { break; }
    if (read === 'quit') break;
    if (read === 'list') {
      for (const peer of room.status()) console.log(peer.label + ' · ' + peer.state);
      continue;
    }
    const m = /^(allow|deny|remove) ([A-Fa-f0-9]{6})$/.exec(read);
    if (!m || !room.decision(m[1], m[2].toUpperCase())) console.log('找不到对应待处理设备，输入 list 查看。');
    else console.log('已处理。');
    await sleep(0);
  }
  await close('房间已关闭。');
} catch {
  await close('未能打开房间：设备名冲突、端口占用或系统未允许局域网访问。不会转用公网。');
  process.exitCode = 1;
}
