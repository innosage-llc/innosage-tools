// Fixed-name, single-interface IPv4 mDNS for the SideSend LAN pilot.
// RFC 6762 §§6-10. This is not service browsing or proof of room identity.
import dgram from 'node:dgram';
import { isIPv4 } from 'node:net';
import os from 'node:os';
import { randomInt } from 'node:crypto';

const GROUP = '224.0.0.251';
const PORT = 5353;
const NAME = Buffer.from('\x08sidesend\x05local\x00');
const TTL = 120;
const privateV4 = ip => isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
const ipNumber = ip => Buffer.from(ip.split('.').map(Number)).readUInt32BE();

function packet(ip, ttl, probe = false) {
  const header = Buffer.alloc(12);
  if (probe) {
    header.writeUInt16BE(1, 4); // QDCOUNT: ANY
    header.writeUInt16BE(1, 8); // NSCOUNT: proposed A
  } else {
    header.writeUInt16BE(0x8400, 2); // QR + AA
    header.writeUInt16BE(1, 6);
  }
  const rr = Buffer.alloc(14);
  rr.writeUInt16BE(1, 0);
  rr.writeUInt16BE(probe ? 1 : 0x8001, 2); // cache flush only in answers
  rr.writeUInt32BE(ttl, 4);
  rr.writeUInt16BE(4, 8);
  rr.writeUInt32BE(ip, 10);
  return Buffer.concat([header, NAME, ...(probe ? [Buffer.from([0,255,0,1,0xc0,12])] : []), rr]);
}

// Bounded wire parser. Compare labels separately (a literal dot is not a separator).
// Accept compression only to previously parsed label boundaries.
function inspect(data, ip) {
  if (data.length < 12 || data.length > 9000) return null;
  const flags = data.readUInt16BE(2);
  if (flags & 0x780f) return null; // opcode, rcode
  const response = !!(flags & 0x8000);
  const counts = [4, 6, 8, 10].map(i => data.readUInt16BE(i));
  if (counts.reduce((a, b) => a + b) > 96) return null;
  let offset = 12;
  const boundaries = new Set();
  function isOurs() {
    let pos = offset, end = 0, length = 0, hops = 0, labels = 0, ours = true;
    while (true) {
      const n = data.readUInt8(pos++);
      if ((n & 0xc0) === 0xc0) {
        const ptr = (n & 63) * 256 + data.readUInt8(pos++);
        if (++hops > 12 || ptr >= pos - 2 || !boundaries.has(ptr)) throw Error('pointer');
        end ||= pos;
        pos = ptr;
        continue;
      }
      boundaries.add(pos - 1);
      if (n === 0) break;
      length += n + 1;
      if (n > 63 || length > 254 || pos + n > data.length) throw Error('name');
      const wanted = labels++ === 0 ? 'sidesend' : 'local';
      ours &&= n === wanted.length && data.toString('latin1', pos, pos + n).toLowerCase() === wanted;
      pos += n;
    }
    offset = end || pos;
    return ours && labels === 2;
  }
  let question = false, known = false, conflict = false, proposal = false;
  for (let section = 0; section < 4; section++) {
    for (let i = 0; i < counts[section]; i++) {
      const ours = isOurs();
      const type = data.readUInt16BE(offset);
      const cls = data.readUInt16BE(offset + 2) & 0x7fff;
      offset += 4;
      if (section === 0) {
        if (ours && (cls === 1 || cls === 255) && (type === 1 || type === 255)) question = true;
        continue;
      }
      const ttl = data.readUInt32BE(offset);
      const size = data.readUInt16BE(offset + 4);
      offset += 6;
      if (offset + size > data.length || (type === 1 && size !== 4) || (type === 28 && size !== 16)) return null;
      if (ours && cls === 1 && ttl > 0 && (type === 1 || type === 28 || type === 5)) {
        const oursA = type === 1 && data.readUInt32BE(offset) === ip;
        if (response) conflict ||= !oursA;
        else if (section === 2) proposal ||= !oursA;
        else if (section === 1 && oursA && ttl >= TTL / 2) known = true;
      }
      offset += size;
    }
  }
  if (offset !== data.length) return null;
  return { conflict, proposal, answer: !response && question && !known };
}

// §6.7: only one exact, uncompressed A/ANY question from an on-link
// ephemeral source. No arbitrary payload/extra RRs. Answer = 48 bytes, TTL 10.
function legacyReply(query, ip) {
  if (query.length !== 32 || (query.readUInt16BE(2) & ~0x0100) !== 0 ||
      query.readUInt16BE(4) !== 1 || query.readUInt32BE(6) !== 0 || query.readUInt16BE(10) !== 0 ||
      query.toString('latin1', 12, 28).toLowerCase() !== NAME.toString() ||
      ![1, 255].includes(query.readUInt16BE(28)) || query.readUInt16BE(30) !== 1) return null;
  const reply = Buffer.concat([query, Buffer.from('c00c000100010000000a000400000000', 'hex')]);
  reply.writeUInt16BE(0x8400 | query.readUInt16BE(2), 2);
  reply.writeUInt16BE(1, 6);
  reply.writeUInt32BE(ip, 44);
  return reply;
}

export async function advertise(address, { sameSubnet, onConflict } = {}) {
  if (!privateV4(address)) throw Error('A private IPv4 address is required');
  const links = Object.values(os.networkInterfaces()).flat().filter(n => !n.internal && n.address === address);
  if (links.length !== 1 || !isIPv4(links[0].netmask)) throw Error('Select one LAN interface');
  const mask = ipNumber(links[0].netmask);
  const ip = ipNumber(address);
  if (!mask) throw Error('Missing subnet mask');
  const probe = packet(ip, TTL, true);
  const answer = packet(ip, TTL);
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

  return new Promise((resolve, reject) => {
    let timer, stopping, live = false, last = -Infinity;
    function stop(goodbye = true) {
      if (stopping) return stopping;
      clearTimeout(timer);
      stopping = new Promise(done => {
        const close = () => {
          try { socket.close(done); } catch { done(); }
        };
        if (live && goodbye) {
          try { socket.send(packet(ip, 0), PORT, GROUP, close); } catch { close(); }
        } else close();
      });
      return stopping;
    }
    function fail() {
      if (stopping) return;
      void stop(false);
      const error = Error('mDNS conflict or network unavailable');
      if (live) onConflict?.(error);
      else reject(error);
    }
    function send(bytes, sent) {
      if (stopping) return;
      try {
        socket.send(bytes, PORT, GROUP, err => {
          if (err) fail();
          else if (!stopping) sent?.();
        });
      } catch { fail(); }
    }
    function respond(interval = 1000) {
      const now = performance.now();
      if (now - last < interval) return;
      last = now;
      send(answer);
    }
    const recent = new Map();
    function legacy(bytes, remote) {
      if (!live || remote.port < 32768 || remote.port > 65535) return;
      const host = ipNumber(remote.address) & ~mask;
      if (host === 0 || host === ~mask) return;
      const now = performance.now();
      for (const [key, time] of recent) if (now - time >= 1000) recent.delete(key);
      if (recent.size >= 8 || recent.has(remote.address)) return;
      const reply = legacyReply(bytes, ip);
      if (!reply) return;
      recent.set(remote.address, now);
      // Ignore transient failures reaching a one-shot client.
      socket.send(reply, remote.port, remote.address, () => {});
    }
    socket.on('error', fail);
    socket.on('message', (bytes, remote) => {
      if (stopping || !privateV4(remote.address)) return;
      if (((ipNumber(remote.address) ^ ip) & mask) !== 0 || (sameSubnet && !sameSubnet(remote.address))) return;
      if (remote.port !== PORT) return legacy(bytes, remote);
      let parsed;
      try { parsed = inspect(bytes, ip); } catch { return; }
      if (!parsed) return;
      // On simultaneous conflicting probes, give up rather than silently renaming.
      if (parsed.conflict || (!live && parsed.proposal)) return fail();
      if (live && parsed.answer) respond(parsed.proposal ? 250 : 1000);
    });

    // Share UDP 5353 with the OS daemon. Only join and transmit on the chosen
    // link. One-shot replies additionally have IP TTL 1.
    socket.bind(PORT, '0.0.0.0', () => {
      if (stopping) return;
      try {
        socket.setMulticastInterface(address);
        socket.addMembership(GROUP, address);
        socket.setTTL(1);
        socket.setMulticastTTL(255);
        socket.setMulticastLoopback(true);
      } catch { fail(); return; }
      let attempts = 0;
      function next() {
        if (attempts++ < 3) {
          send(probe, () => { timer = setTimeout(next, 250); });
        } else {
          last = performance.now();
          send(answer, () => {
            live = true;
            timer = setTimeout(() => respond(), 1001);
            resolve(() => stop());
          });
        }
      }
      timer = setTimeout(next, randomInt(251));
    });
  });
}
