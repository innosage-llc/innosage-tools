import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { localAddress, localDescription, validSdp } from '../lib/sidesend-sdp.mjs';
import { selectedLocal, signaling } from '../lib/sidesend-rtc.mjs';
import { documentPolicy } from './tools-export.mjs';

test('only direct UDP host pairs on an identified, successful transport qualify', () => {
  const stats = new Map([
    ['t', { type: 'transport', selectedCandidatePairId: 'p' }],
    ['p', { state: 'succeeded', localCandidateId: 'a', remoteCandidateId: 'b' }],
    ['a', { candidateType: 'host', address: '10.1.1.1', protocol: 'udp' }],
    ['b', { candidateType: 'host', address: crypto.randomUUID() + '.local', protocol: 'udp' }],
  ]);
  assert.equal(selectedLocal(stats), true);
  for (const override of [{ candidateType: 'relay' }, { candidateType: 'srflx' }, { candidateType: 'prflx' },
    { networkType: 'vpn' }, { address: '203.0.113.1' }, { protocol: 'tcp' }]) {
    assert.equal(selectedLocal(new Map([...stats, ['b', { ...stats.get('b'), ...override }]])), false);
  }
  stats.get('p').state = 'checking';
  assert.equal(selectedLocal(stats), false);
  stats.delete('t');
  assert.equal(selectedLocal(stats), false);
});

test('single data-only description contains no relay or public Internet candidates', () => {
  const offer = [
    'v=0', 'o=- 1234567 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0',
    'm=application 55555 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 203.0.113.2',
    'a=candidate:1284891048 1 udp 2113937151 192.168.1.2 51523 typ host generation 0 network-cost 999',
    'a=candidate:1284891049 1 udp 2113937151 203.0.113.2 51524 typ relay generation 0',
    'a=ice-ufrag:ABCD', 'a=ice-pwd:abcdefghijklmnopqrstuvwx',
    'a=fingerprint:sha-256 ' + 'AB:'.repeat(31) + 'AA',
    'a=setup:actpass', 'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144', '',
  ].join('\r\n');
  assert.equal(validSdp(offer), false);
  const sdp = localDescription(offer);
  assert.equal(validSdp(sdp), true);
  assert.doesNotMatch(sdp, /203\.0\.113|relay|55555/);
  assert.throws(() => localDescription(offer.replace('192.168.1.2', '203.0.113.3')));
  for (const address of ['127.0.0.1', '169.254.169.254', '224.0.0.1', '10.256.1.1', '8.8.8.8', 'foo.local', '::1', '198.18.0.1'])
    assert.equal(localAddress(address), false);
  for (const suffix of ['a=custom:payload', 'm=audio 9 RTP/AVP 0', 'a=ice-pwd:duplicate', 'a=mid:0'])
    assert.equal(validSdp(sdp + suffix + '\r\n'), false);
});

test('legacy MV3 identity remains stable and the SideSend page cannot use its cloud signaling', () => {
  const manifest = JSON.parse(readFileSync('extensions/sidesend-host/manifest.json'));
  const id = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex')
    .slice(0, 32).replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
  assert.equal(id, 'ndkhhlnhjffloipdggeflbemeeibamem');
  assert.equal(manifest.manifest_version, 3);
  for (const field of ['permissions', 'host_permissions', 'content_scripts', 'externally_connectable'])
    assert.equal(field in manifest, false);
  const ws = new URL(signaling).origin;
  assert.ok(manifest.content_security_policy.extension_pages.includes('connect-src ' + ws));
  const sidesend = documentPolicy('', false, true);
  assert.ok(sidesend.includes('http://sidesend.local:48862'));
  assert.ok(!sidesend.includes(ws));
  assert.ok(!documentPolicy('').includes(ws));
  assert.ok(!documentPolicy('', true).includes(ws));
  assert.ok(!readFileSync('app/sidesend/guest.tsx', 'utf8').includes('sidesend-host-' + manifest.version + '.zip'));
});
