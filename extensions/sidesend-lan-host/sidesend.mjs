// SideSend LAN host pilot, readable source. Node stdlib only, no network downloads.
import { networkInterfaces } from 'node:os';
import { stdin } from 'node:process';
import { advertise } from './mdns.mjs';
import { createRoom, PORT, siteConfig } from './room.mjs';
import { pickLanLink } from './lan-link.mjs';
import { validSdp } from './sidesend-sdp.mjs';

if (Number(process.versions.node.split('.')[0]) < 22) {
  console.error('需要 Node.js 22+。请到 https://nodejs.org/download 手动安装，再打开启动文件。');
  process.exit(1);
}
if (!stdin.isTTY) {
  console.error('请在前台终端或命令提示符打开启动文件。不会在后台开房。');
  process.exit(1);
}

// prepare-sidesend.py replaces this one literal in production packages.
const site = 'staging';
const entry = siteConfig(site).origin + '/tools/sidesend';
console.log('SideSend · 桌边传 LAN 房主 v0.3.5' + (site === 'staging' ? '（测试）' : ''));
const link = pickLanLink(networkInterfaces(), process.platform);
if (link.issue) {
  console.error(link.issue === 'ambiguous' ? '发现多个可用网络接口，未自动开房。请用只有一个局域网接口的房主电脑。'
    : '没有找到可用的私有 IPv4 接口，未开房。请确认房主电脑已连接可信的 Wi-Fi 或网线。');
  process.exit(1);
}
const life = 30 * 60 * 1000;
const room = createRoom({ sameSubnet: link.sameSubnet, validateSdp: validSdp, life, inviteAddress: link.address, forward: true, short: true, site });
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
  if (note) console.log(note);
}
process.once('SIGTERM', () => void close('房间已关闭。'));
process.once('SIGINT', () => void close('房间已关闭。'));
if (process.platform !== 'win32') process.once('SIGHUP', () => void close('房间已关闭。'));
try {
  stop = await advertise(link.address, { sameSubnet: link.sameSubnet, onConflict: () => void close('本地名称冲突。房间已关闭。') });
  if (ending) { await stop?.(); process.exit(1); }
  await new Promise((resolve, reject) => room.server.listen({ host: link.address, port: PORT, exclusive: true }, resolve).once('error', reject));
  if (ending) { room.server.close(); process.exit(1); }
  console.log('房间已开。把窗口保持打开，最长 30 分钟。仅在可信网络使用，房间不会验证访客身份。');
  console.log('同一可信网络的设备可打开桌边传并点击「加入本地房间」加入。不需要房主操作。');
  console.log('文件默认直传。双方直连失败时，网页可选择由本机临时转发加密内容；不写磁盘、不上传云端。');
  console.log('按 Ctrl+C 或关闭窗口关房并停止中转。');
  let lastInvitationUntil;
  function reportInvitation() {
    const current = room.invitation();
    if (!current || current.until === lastInvitationUntil) return;
    lastInvitationUntil = current.until;
    const { ip, key, token, until } = current;
    console.log('找不到房间时，把下面的链接发给同一可信网络的访客。最多有效 8 分钟，过期请使用窗口里的新链接。不要公开分享：');
    console.log(entry + '#sidesend=1.' + [ip,key,token,until].join('~'));
  }
  reportInvitation();
  tick = setInterval(() => {
    room.sweep();
    reportInvitation();
  }, 5000);
  deadline = setTimeout(() => void close('房间已到期。'), life);
} catch {
  await close('未能打开房间：本地名称冲突、端口占用或系统未允许本地网络访问。不会改用公网。');
  process.exitCode = 1;
}
