import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { initialSdp, signalCandidate } from '../app/lan-share/peer.ts';

test('trickle starts with candidate-free SDP and cross-egress ICE keeps only mDNS', () => {
  const source = [
    'v=0',
    'o=- 12345 2 IN IP4 192.168.1.5',
    'c=IN IP6 2001:db8::5',
    'a=candidate:1 1 udp 2121 a-b.local 12345 typ host',
    'a=remote-candidates:1 192.168.1.5 12345',
    'a=end-of-candidates',
  ].join('\r\n');
  const sdp = initialSdp(source);
  assert.doesNotMatch(sdp, /candidate:|end-of-candidates|192\.168\.1\.5|2001:db8/);
  assert.match(sdp, /c=IN IP4 0\.0\.0\.0/);
  const address = 'candidate:2 1 udp 2121 10.0.0.5 12345 typ host';
  assert.equal(signalCandidate({ candidate: address }, true), null);
  assert.equal(signalCandidate({ candidate: address }, false)?.candidate, address);
  assert.equal(signalCandidate({ candidate: 'candidate:3 1 udp 2121 1.1.1.1 12345 typ srflx' }, false), null);
  const mdns = 'candidate:1 1 udp 2121 a-b.local 12345 typ host';
  assert.equal(signalCandidate({ candidate: mdns + ' raddr 192.168.1.5 rport 12345' }, true)?.candidate, mdns);
});

test('different egresses are invisible in v3 but discover each other in v5', { timeout: 10_000 }, async t => {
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
  const first = await join('v5', ipv4);
  const arrival = receive(first.socket);
  const second = await join('v5', ipv6);
  assert.equal(second.peers.find(peer => peer.id === first.id)?.sameEgress, false);
  assert.equal((await arrival).sameEgress, false);
  const same = await join('v5', ipv4);
  assert.equal(same.peers.find(peer => peer.id === first.id)?.sameEgress, true);
});
