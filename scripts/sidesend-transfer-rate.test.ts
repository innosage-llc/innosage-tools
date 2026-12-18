import assert from 'node:assert/strict';
import test from 'node:test';
import { TRANSFER_STALL_MS, TransferRate } from '../app/sidesend/transfer-rate.ts';

test('starts without a speed and does not extrapolate a fast first chunk', () => {
  const rate = new TransferRate(50_000);
  assert.deepEqual(rate.snapshot(50_000), { lastProgressAt: 50_000 });
  rate.note(512 * 1024, 50_010);
  assert.deepEqual(rate.snapshot(50_010), { lastProgressAt: 50_010 });
  rate.note(1024 * 1024, 50_500);
  assert.deepEqual(rate.snapshot(50_500), { speedBps: 2 * 1024 * 1024, lastProgressAt: 50_500 });
});

test('carries only a recent window of completed plaintext bytes', () => {
  const rate = new TransferRate(0);
  for (let t = 125; t <= 16_000; t += 125) {
    const bytes = t <= 8_000 ? t * 10_000 : 80_000_000 + (t - 8_000) * 1_000;
    rate.note(bytes, t);
  }
  assert.deepEqual(rate.snapshot(16_000), { speedBps: 1_000_000, lastProgressAt: 16_000 });
});

test('stops reporting a stale speed when stuck and warms up after a gap', () => {
  const rate = new TransferRate(0);
  rate.note(4_000, 1_000);
  assert.equal(rate.snapshot(1_000).speedBps, 4_000);
  assert.equal(rate.snapshot(1_000 + TRANSFER_STALL_MS).speedBps, undefined);
  rate.note(8_000, 4_000);
  assert.deepEqual(rate.snapshot(4_000), { lastProgressAt: 4_000 });
  rate.note(10_000, 5_000);
  assert.deepEqual(rate.snapshot(5_000), { speedBps: 6_000, lastProgressAt: 5_000 });
});

test('control acknowledgements, duplicate samples and reversed time do not refresh progress', () => {
  const rate = new TransferRate(0);
  rate.note(2_048, 600);
  rate.note(2_048, 900);
  rate.note(3_000, 599);
  rate.note(Number.POSITIVE_INFINITY, 1_000);
  rate.note(5_000, Number.NaN);
  assert.deepEqual(rate.snapshot(3_100), { lastProgressAt: 600 });
});

test('handles bursts sharing a timestamp and the largest safe byte count', () => {
  const rate = new TransferRate(0);
  rate.note(8_000, 100);
  rate.note(10_000, 100);
  assert.deepEqual(rate.snapshot(500), { speedBps: 20_000, lastProgressAt: 100 });
  rate.note(Number.MAX_SAFE_INTEGER, 1_000);
  assert.equal(rate.snapshot(1_000).speedBps, Number.MAX_SAFE_INTEGER);
});
