// The Cloudflare-observed egress narrows candidates. It is not proof of a shared LAN.
export function networkGroup(address) {
  if (typeof address !== 'string') return null;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address) && address.split('.').every(part => Number(part) <= 255)) {
    return `v4:${address.split('.').map(Number).join('.')}`;
  }
  if (!address.includes(':') || !/^[\da-f:.]+$/i.test(address)) return null;
  try {
    const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
    const [left, right] = canonical.split('::');
    const head = left ? left.split(':') : [];
    const tail = right ? right.split(':') : [];
    const expanded = right === undefined ? head : [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail];
    return `v6:${expanded.slice(0, 4).join(':')}`;
  } catch { return null; }
}
