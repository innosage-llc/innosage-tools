import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { localSdp } from '../app/lan-share/peer.ts';

test('cross-egress SDP keeps browser local names and drops numeric addresses', () => {
  const candidates = [
    'v=0',
    'o=- 12345 2 IN IP4 192.168.1.5',
    'c=IN IP6 2001:db8::5',
    'a=candidate:1 1 udp 2121 a-b.local 12345 typ host raddr 192.168.1.5 rport 12345',
    'a=candidate:2 1 udp 2121 10.0.0.5 12345 typ host',
    'a=candidate:3 1 udp 2121 1.1.1.1 12345 typ srflx',
    'a=remote-candidates:1 192.168.1.5 12345',
  ];
  const sdp = localSdp(candidates.join('\r\n'), true);
  assert.match(sdp, /a-b\.local 12345 typ host(?:\r?\n|$)/);
  for (const address of ['192.168.1.5', '2001:db8::5', '10.0.0.5', '1.1.1.1']) assert.ok(!sdp.includes(address));
  assert.throws(() => localSdp(candidates.filter(line => !line.includes('.local')).join('\r\n'), true));
});

test('different egresses are invisible in v3 but discover each other in v4', { timeout: 10_000 }, async t => {
  const clients = [];
  t.after(() => clients.forEach(socket => socket.terminate()));
  const receive = async socket => JSON.parse(String((await once(socket, 'message'))[0]));
  async function join(version, ip) {
    const key = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const raw = Buffer.from(await crypto.subtle.exportKey('raw', key.publicKey)).toString('base64');
    const socket = new WebSocket(`ws://127.0.0.1:8879/nearby/${version}`, {
      origin: 'http://127.0.0.1:3187', headers: { 'X-Test-Egress': ip },
    });
    clients.push(socket);
    await once(socket, 'open');
    const ready = receive(socket);
    socket.send(JSON.stringify({ kind: 'register', key: raw }));
    return { socket, ...await ready };
  }
  const ipv4 = '198.51.100.1';
  const ipv6 = '2001:db8:1::1';
  assert.deepEqual((await join('v3', ipv4)).peers, []);
  assert.deepEqual((await join('v3', ipv6)).peers, []);
  const first = await join('v4', ipv4);
  const arrival = receive(first.socket);
  const second = await join('v4', ipv6);
  assert.equal(second.peers.find(peer => peer.id === first.id)?.sameEgress, false);
  assert.equal((await arrival).sameEgress, false);
  const same = await join('v4', ipv4);
  assert.equal(same.peers.find(peer => peer.id === first.id)?.sameEgress, true);
});
