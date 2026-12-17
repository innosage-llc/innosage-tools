import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pickLanLink } from '../extensions/sidesend-lan-host/lan-link.mjs';

const adapter = (address, { family = 'IPv4', netmask = '255.255.255.0', internal = false } = {}) =>
  [{ address, family, netmask, internal }];

test('chooses a single matching private link; excludes VPNs, VM NICs and non-private addresses', () => {
  const link = pickLanLink({ en0: adapter('192.168.7.2'),
    utun2: adapter('172.18.1.6'), en1: adapter('203.0.113.50'), bridge0: adapter('192.168.9.3') }, 'darwin');
  assert.equal(link.address, '192.168.7.2');
  assert.equal(link.sameSubnet('192.168.7.31'), true);
  for (const address of ['192.168.8.31', '203.0.113.51', '100.64.0.3', '::ffff:192.168.7.3', '127.0.0.1']) {
    assert.equal(link.sameSubnet(address), false);
  }
  assert.equal(pickLanLink({ 'Wi-Fi': adapter('10.8.2.2'), 'vEthernet (Hyper-V)': adapter('172.30.1.7'),
    Loopback: adapter('127.0.0.1', { internal:true }), VPN: adapter('10.7.1.6') }, 'win32').address, '10.8.2.2');
});

test('does not guess when no candidate or multiple private interfaces are viable', () => {
  assert.deepEqual(pickLanLink({ en0: adapter('169.254.1.2'), en1: adapter('192.168.7.3', {netmask:'0.0.0.0'}),
    en2: adapter('192.168.7.4', {netmask:'255.128.128.0'}) }, 'darwin'), { issue:'unavailable' });
  assert.deepEqual(pickLanLink({ en0: adapter('192.168.7.2'), en1: adapter('192.168.7.3') }, 'darwin'), { issue:'ambiguous' });
  assert.deepEqual(pickLanLink({ 'Wi-Fi': adapter('192.168.7.2'), 'Ethernet': adapter('10.3.4.5') }, 'win32'), { issue:'ambiguous' });
});
