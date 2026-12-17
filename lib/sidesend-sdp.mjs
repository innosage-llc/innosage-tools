// This narrow staging profile deliberately refuses Internet, TCP, STUN and
// relay candidates. Host candidates are reachability hints, not identity.
const candidate = /^a=candidate:[a-z0-9+/]{1,32} 1 udp \d{1,10} ([a-z0-9.:-]+) (\d{1,5}) typ host(?: (?:generation|network-id|network-cost) \d{1,10})*(?: ufrag [\w+/-]{4,64})?$/i;
const mdns = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.local$/i;

export function localAddress(address) {
  if (typeof address !== 'string') return false;
  if (mdns.test(address)) return true;
  if (/^f[cd][0-9a-f]{2}:[0-9a-f:]+$/i.test(address)) {
    try { return new URL('http://[' + address + ']/').hostname.startsWith('[f'); }
    catch { return false; }
  }
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(address)) return false;
  const octets = address.split('.').map(Number);
  const [a, b] = octets;
  return octets.every(n => n < 256) && (a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b < 32));
}

function usable(line) {
  const match = candidate.exec(line);
  return !!match && localAddress(match[1]) && Number(match[2]) > 1023 && Number(match[2]) <= 65535;
}

// Only a single, ordinary, non-trickle datachannel description. Don't turn
// discovery into a generic application relay or an arbitrary address dialer.
const allowed = [
  /^v=0$/, /^o=- \d{1,24} \d{1,10} IN IP4 127\.0\.0\.1$/, /^s=-$/, /^t=0 0$/,
  /^a=group:BUNDLE 0$/, /^a=extmap-allow-mixed$/, /^a=msid-semantic: WMS ?$/,
  /^m=application 9 UDP\/DTLS\/SCTP webrtc-datachannel$/, /^c=IN IP4 0\.0\.0\.0$/,
  /^a=ice-ufrag:[\w+/-]{4,64}$/, /^a=ice-pwd:[\w+/-]{22,128}$/, /^a=ice-options:trickle$/,
  /^a=fingerprint:sha-256 (?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/i, /^a=setup:(actpass|active|passive)$/,
  /^a=mid:0$/, /^a=sctp-port:5000$/, /^a=max-message-size:\d{1,10}$/, /^a=end-of-candidates$/,
];

export function validSdp(sdp) {
  if (typeof sdp !== 'string' || sdp.length > 6144 || !sdp.endsWith('\r\n')) return false;
  const lines = sdp.slice(0, -2).split('\r\n');
  const seen = new Set();
  let candidates = 0;
  for (const line of lines) {
    if (usable(line)) { candidates++; continue; }
    const index = allowed.findIndex(pattern => pattern.test(line));
    if (index < 0 || seen.has(index)) return false;
    seen.add(index);
  }
  return candidates > 0 && candidates <= 12 && [0, 1, 2, 3, 7, 8, 9, 10, 12, 13, 14, 15].every(i => seen.has(i));
}

export function localDescription(sdp) {
  const filtered = sdp.split(/\r?\n/).filter(line => !line.startsWith('a=candidate:') || usable(line))
    .map(line => {
      if (line.startsWith('m=application ')) return line.replace(/^m=application \d+ /, 'm=application 9 ');
      if (line.startsWith('c=IN ')) return 'c=IN IP4 0.0.0.0';
      return line;
    }).join('\r\n');
  if (!validSdp(filtered)) throw new Error('no-local-route');
  return filtered;
}
