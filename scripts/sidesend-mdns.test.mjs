import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import dgram from 'node:dgram';
import os from 'node:os';
import { advertise } from '../extensions/sidesend-lan-host/mdns.mjs';

const address = '192.168.42.3';
const peer = '192.168.42.4';
const group = '224.0.0.251';
const hex = h => Buffer.from(h, 'hex');
const name = '087369646573656e64056c6f63616c00';
const query = hex('000000000001000000000000' + name + '00010001');
const probe = hex('000000000001000000010000' + name + '00ff0001c00c00010001000000780004c0a82a03');
const answer = hex('000084000000000100000000' + name + '00018001000000780004c0a82a03');
const mutate = (bytes, n, byte) => { const copy = Buffer.from(bytes); copy[n] = byte; return copy; };

// No real sockets or multicast traffic in this suite.
function fake(t) {
  const socket = new EventEmitter();
  const sent = [];
  let closed = 0;
  t.mock.method(os, 'networkInterfaces', () => ({ lan: [{ address, netmask: '255.255.255.0', internal: false }] }));
  t.mock.method(dgram, 'createSocket', opts => {
    assert.deepEqual(opts, { type: 'udp4', reuseAddr: true });
    return socket;
  });
  socket.bind = (p, a, cb) => { assert.equal(p, 5353); assert.equal(a, '0.0.0.0'); cb(); };
  socket.setMulticastInterface = a => assert.equal(a, address);
  socket.addMembership = (g, a) => { assert.equal(g, group); assert.equal(a, address); };
  socket.setMulticastTTL = ttl => assert.equal(ttl, 255);
  socket.setTTL = ttl => assert.equal(ttl, 1);
  socket.setMulticastLoopback = enabled => assert.equal(enabled, true);
  socket.send = (packet, port, addr, cb) => { sent.push([packet, port, addr]); cb(); };
  socket.close = done => { closed++; done(); };
  const emit = (bytes, a = peer, port = 5353) => socket.emit('message', bytes, { address: a, port });
  return { emit, sent, closed: () => closed };
}

test('requires an actual private interface and fails closed on startup collisions', async t => {
  const { emit, sent, closed } = fake(t);
  for (const invalid of ['0.0.0.0', '127.0.0.1', '100.64.0.1', '203.0.113.1', '192.168.42.9']) {
    await assert.rejects(advertise(invalid));
  }
  const starting = advertise(address);
  emit(mutate(probe, probe.length - 1, 4));
  await assert.rejects(starting, /conflict/);
  assert.equal(closed(), 1);
  assert.equal(sent.length, 0);
});

test('probe, announce, answer only canonical on-link questions, rate-limit & goodbye', async t => {
  const { emit, sent, closed } = fake(t);
  const stop = await advertise(address, { sameSubnet: a => !a.endsWith('.22') });
  t.after(stop);
  assert.deepEqual(sent, [probe, probe, probe, answer].map(bytes => [bytes, 5353, group]));
  emit(query);
  assert.equal(sent.length, 4);
  await sleep(1050);
  assert.deepEqual(sent[4], [answer, 5353, group]);
  await sleep(1010);
  emit(query, '192.168.42.22');
  emit(query, '192.168.41.4');
  emit(query, '203.0.113.1');
  emit(query, peer, 53);
  emit(answer);
  emit(mutate(query, 13, 0x61)); // different host
  emit(mutate(query, 29, 28)); // AAAA
  emit(mutate(query, 31, 3)); // CH
  emit(mutate(query, 5, 200));
  emit(mutate(query, 2, 8));
  emit(mutate(query, 12, 70));
  emit(mutate(query, 12, 0xc0));
  emit(Buffer.concat([query, hex('ff')]));
  emit(Buffer.concat([mutate(query, 5, 2), hex('c02000010001')])); // pointer loop
  emit(Buffer.concat([mutate(query, 7, 1), hex('c00c00010001000000400004c0a82a03')])); // known
  emit(Buffer.alloc(9001));
  for (let i = 0; i < query.length; i++) emit(query.subarray(0, i));
  assert.equal(sent.length, 5);
  const first = mutate(mutate(query, 13, 0x53), 29, 28);
  emit(Buffer.concat([mutate(first, 5, 2), hex('c00c00ff8001')])); // mixed-case, compressed ANY/QU
  for (let i = 0; i < 50; i++) emit(query);
  assert.equal(sent.length, 6);
  assert.deepEqual(sent[5], [answer, 5353, group]);
  await stop();
  await stop();
  emit(query);
  assert.equal(closed(), 1);
  assert.equal(sent.length, 7);
  assert.deepEqual(sent[6], [mutate(answer, 35, 0), 5353, group]);
});

test('only tightly bounded, single-question, high-port same-link one-shot replies', async t => {
  const { emit, sent } = fake(t);
  const stop = await advertise(address);
  t.after(stop);
  const one = hex('beef01000001000000000000' + name + '00010001');
  emit(one, '192.168.42.255', 48000);
  emit(one, '192.168.42.0', 48000);
  emit(one, '192.168.41.4', 48000);
  emit(one, peer, 32767);
  for (const invalid of [mutate(one, 12, 0), mutate(one, 29, 28), mutate(one, 2, 128),
    mutate(one, 5, 2), mutate(one, 7, 1), Buffer.concat([one, one]), probe]) emit(invalid, peer, 48000);
  assert.equal(sent.length, 4);
  emit(one, peer, 48000);
  assert.deepEqual(sent[4], [hex('beef85000001000100000000' + name + '00010001c00c000100010000000a0004c0a82a03'), 48000, peer]);
  for (let i = 0; i < 100; i++) emit(one, peer, 48001 + i);
  assert.equal(sent.length, 5);
  for (let i = 5; i < 40; i++) emit(mutate(one, 29, 255), '192.168.42.' + i, 48001);
  assert.equal(sent.length, 12);
});

test('live collision immediately suspends publication without flushing a different owner', async t => {
  const { emit, sent, closed } = fake(t);
  let calls = 0;
  const stop = await advertise(address, { onConflict: () => calls++ });
  t.after(stop);
  const other = mutate(answer, answer.length - 1, 4);
  emit(mutate(other, 35, 0));
  emit(other, '192.168.41.4');
  emit(answer);
  assert.equal(calls, 0);
  emit(other);
  emit(other);
  await stop();
  assert.equal(closed(), 1);
  assert.equal(calls, 1);
  assert.equal(sent.length, 4);
});
