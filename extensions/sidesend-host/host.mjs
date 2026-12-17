import { direct, guestName, packet, roomLease, signaling, validId } from './sidesend-rtc.mjs';
import { validSdp } from './sidesend-sdp.mjs';

const el = id => document.getElementById(id);
const create = el('create');
const closeRoom = el('close');
const requests = el('requests');
const members = el('members');
let current;

function button(label, test, action) {
  const element = document.createElement('button');
  element.textContent = label;
  element.dataset.testid = test;
  element.onclick = action;
  return element;
}

function start() {
  if (current) return;
  const room = crypto.randomUUID();
  const ws = new WebSocket(signaling + 'host');
  const guests = new Map();
  const introductions = new Map();
  const counts = { matched: 0, verified: 0, failed: 0 };
  let family = '';
  const lease = roomLease(() => finish('房间或连接已到期，请重新开房。'));
  create.disabled = true;
  el('status').textContent = '正在连接匹配服务…';
  current = { finish };
  const heartbeat = setInterval(ping, 25_000);
  const clock = setInterval(updateClock, 15_000);

  function updateClock() {
    if (!lease.live()) return;
    if (!el('active').hidden) el('status').textContent = '还剩 ' + Math.ceil((lease.until - Date.now()) / 60_000) +
      ' 分钟。请访客打开桌边传，点「查找附近房间」。';
  }

  function ping() {
    if (ws.readyState === WebSocket.OPEN) ws.send('{"t":"ping"}');
  }

  function finish(reason) {
    if (current?.finish !== finish) return;
    current = null;
    lease.dispose();
    clearInterval(heartbeat);
    clearInterval(clock);
    for (const guest of guests.values()) guest.link.close();
    guests.clear();
    introductions.clear();
    ws.close();
    requests.replaceChildren();
    members.replaceChildren();
    create.hidden = create.disabled = false;
    closeRoom.hidden = el('active').hidden = true;
    el('title').textContent = '开启一个临时房间';
    el('status').textContent = reason;
  }

  function count(key) { counts[key] = Math.min(999, counts[key] + 1); }

  function render() {
    const diagnostic = el('diagnostic');
    Object.assign(diagnostic.dataset, counts);
    diagnostic.textContent = (family ? '匹配连接：' + family + '。' : '') + '已匹配 ' + counts.matched + ' 次；已通过直连 ' + counts.verified + ' 次；未通过直连 ' + counts.failed + ' 次。';
    requests.replaceChildren();
    members.replaceChildren();
    for (const peer of guests.values()) {
      if (!['pending', 'approved'].includes(peer.stage)) continue;
      const row = document.createElement('div');
      row.className = 'row';
      const title = document.createElement('b');
      title.textContent = guestName(peer.id);
      row.append(title);
      if (peer.stage === 'pending') {
        const yes = button('允许', 'allow', () => admit(peer));
        yes.className = 'accent';
        row.append(button('拒绝', 'deny', () => drop(peer.id)), yes);
        requests.append(row);
      } else {
        row.append(button('移出', 'remove', () => drop(peer.id)));
        members.append(row);
      }
    }
    if (!requests.childElementCount) requests.textContent = '暂无申请';
    if (!members.childElementCount) members.textContent = '尚无设备加入';
  }

  function send(peer, message) {
    if (!lease.live() || peer.channel?.readyState !== 'open') return drop(peer.id);
    try { peer.channel.send(JSON.stringify(message)); } catch { drop(peer.id); }
  }

  function drop(id, kick = true) {
    const peer = guests.get(id);
    if (!peer) return;
    if (!peer.channel) count('failed');
    guests.delete(id);
    if (kick && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'kick', id }));
    peer.link.close();
    for (const [key, pair] of introductions) {
      if (pair.caller === id || pair.callee === id) introductions.delete(key);
    }
    if (peer.stage === 'approved') {
      for (const other of guests.values()) {
        if (other.stage === 'approved') send(other, { t: 'left', id });
      }
    }
    render();
  }

  function admit(peer) {
    if (!lease.live() || peer.stage !== 'pending' || !guests.has(peer.id)) return;
    peer.stage = 'approved';
    send(peer, { t: 'approved' });
    for (const other of guests.values()) {
      if (other.stage !== 'approved' || other === peer || !guests.has(peer.id)) continue;
      const key = crypto.randomUUID();
      introductions.set(key, { caller: peer.id, callee: other.id, offered: false });
      send(other, { t: 'pair', caller: false, id: peer.id, key });
      send(peer, { t: 'pair', caller: true, id: other.id, key });
    }
    render();
  }

  function handle(peer, raw) {
    if (!lease.live() || guests.get(peer.id) !== peer) return;
    const msg = packet(raw);
    if (peer.stage === 'candidate' && msg?.t === 'apply' && Object.keys(msg).length === 1) {
      peer.stage = 'pending';
      render();
      return;
    }
    // One offer and one answer for each host-authorized edge. Never relay
    // application messages, binary data, peer-chosen identities, or file metadata.
    if (peer.stage !== 'approved' || !msg || Object.keys(msg).length !== 4 ||
        !validId(msg.key) || !validId(msg.id) || !validSdp(msg.sdp)) return drop(peer.id);
    const pair = introductions.get(msg.key);
    const to = guests.get(msg.id);
    if (!to) return; // The other tab left during ICE gathering.
    if (!pair || to.stage !== 'approved') return drop(peer.id);
    if (!pair.offered && msg.t === 'offer' && peer.id === pair.caller && to.id === pair.callee) {
      pair.offered = true;
    } else if (pair.offered && msg.t === 'answer' && peer.id === pair.callee && to.id === pair.caller) {
      introductions.delete(msg.key);
    } else return drop(peer.id);
    send(to, { t: msg.t, id: peer.id, sdp: msg.sdp, key: msg.key });
  }

  function invite(id) {
    const peer = { id, stage: 'candidate' };
    count('matched');
    let link;
    try {
      link = direct(id, true, channel => {
        peer.channel = channel;
        count('verified');
        render();
        channel.onmessage = event => handle(peer, event.data);
        send(peer, { t: 'room', room });
      }, () => drop(id));
    } catch {
      count('failed');
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'kick', id }));
      render();
      return;
    }
    peer.link = link;
    guests.set(id, peer);
    render();
    void link.signal().then(sdp => {
      if (guests.has(id) && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'offer', id, sdp }));
    }).catch(() => drop(id));
  }

  ws.onopen = ping;
  ws.onclose = ({ code }) => finish(code === 4004 ? '房间已到期。' : '开房失败或网络已断开。请检查是否已有房间，然后重试。');
  ws.onmessage = ({ data }) => {
    if (current?.finish !== finish) return;
    if (!lease.live()) return;
    const msg = packet(data);
    if (msg?.t === 'pong') return lease.pong();
    if (msg?.t === 'ready') {
      if (!lease.bind(msg.until)) return;
      family = msg.family === 'IPv4' || msg.family === 'IPv6' ? msg.family : '';
      el('title').textContent = '房间 ' + room.slice(0, 6).toUpperCase();
      create.hidden = true;
      closeRoom.hidden = el('active').hidden = false;
      updateClock();
      render();
    } else if (validId(msg?.id)) {
      if (msg.t === 'guest' && !guests.has(msg.id)) invite(msg.id);
      if (msg.t === 'left') drop(msg.id, false);
      if (msg.t === 'answer') void guests.get(msg.id)?.link.signal(msg.sdp).catch(() => drop(msg.id));
    }
  };
}

create.onclick = start;
closeRoom.onclick = () => current?.finish('房间已关闭。');
window.addEventListener('pagehide', () => current?.finish('房间已关闭。'));
