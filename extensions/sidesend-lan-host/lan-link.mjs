import { isIPv4 } from 'node:net';

const privateV4 = address => isIPv4(address) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address);
const number = address => address.split('.').reduce((n, part) => n * 256 + Number(part), 0) >>> 0;

function usableMask(mask) {
  if (!isIPv4(mask)) return false;
  const inverse = (~number(mask)) >>> 0;
  // Never allow default/host-only masks or an invalid non-contiguous mask.
  return inverse >= 3 && inverse < 0x01000000 && (inverse & (inverse + 1)) === 0;
}

export function pickLanLink(interfaces, platform) {
  const excluded = /^(awdl|llw|utun|tun|tap|wg|veth|docker|vmnet|vbox|bridge|ipsec|vEthernet)|vpn|wireguard|tailscale|hyper-v|virtual|loopback/i;
  const candidates = Object.entries(interfaces).flatMap(([name, addresses]) =>
    excluded.test(name) || (platform === 'darwin' && !/^en\d+$/.test(name)) ? [] : (addresses ?? [])
      .filter(entry => entry.family === 'IPv4' && !entry.internal && privateV4(entry.address) && usableMask(entry.netmask))
      .map(entry => ({ address: entry.address, netmask: entry.netmask })));
  if (candidates.length !== 1) return { issue: candidates.length ? 'ambiguous' : 'unavailable' };
  const link = candidates[0];
  const mask = number(link.netmask);
  const prefix = number(link.address) & mask;
  return { address: link.address, sameSubnet: ip => privateV4(ip) && (number(ip) & mask) === prefix };
}
