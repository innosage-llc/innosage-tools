import assert from 'node:assert/strict';
import { test } from 'node:test';
import { networkGroup } from '../workers/lan-share/network.mjs';

test('IPv4 discovery groups share an exact egress address', () => {
  assert.equal(networkGroup('203.0.113.6'), 'v4:203.0.113.6');
  assert.notEqual(networkGroup('203.0.113.6'), networkGroup('203.0.113.7'));
});

test('IPv6 temporary addresses share a /64 regardless of compression', () => {
  assert.equal(networkGroup('2001:0db8:1:0:aaaa::1'), networkGroup('2001:db8:1::b'));
  assert.notEqual(networkGroup('2001:db8:1:ab::1'), networkGroup('2001:db8:1:ac::1'));
});

test('Missing and malformed addresses have no production discovery group', () => {
  for (const bad of ['malformed', '1.2.3.999', '1.2.3.4, 5.6.7.8', '::::', null]) assert.equal(networkGroup(bad), null);
});
