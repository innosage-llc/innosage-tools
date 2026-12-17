// The edge IP is a *discovery hint*, not proof of LAN membership or identity.
// Do not use X-Forwarded-For, a client-selected room, or a global fallback.
export function networkKey(ip) {
  if (!ip || ip.length > 39) return null;
  if (/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(ip)) {
    return ip.split(".").every(n => Number(n) <= 255) ? "v4:" + ip : null;
  }

  // Expand only well-formed IPv6. Reject mapped/compatible IPv4 (which
  // would otherwise collapse unrelated clients into a single /64).
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const [head, tail = []] = halves.map(s => s ? s.split(":") : []);
  if (![...head, ...tail].every(s => /^[a-f0-9]{1,4}$/i.test(s))) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const prefix = [...head, ...Array(missing).fill("0"), ...tail]
    .slice(0, 4).map(s => Number.parseInt(s, 16).toString(16)).join(":");
  // Cloudflare uses a shared address for cross-zone Worker subrequests.
  if (prefix === "0:0:0:0" || prefix === "2a06:98c0:3600:0") return null;
  return "v6:" + prefix;
}

export function authorize(request) {
  const url = new URL(request.url);
  if (url.protocol !== "https:" || request.headers.has("CF-Worker")) return 403;
  if (url.search || !["/v1/host", "/v1/guest"].includes(url.pathname)) return 404;
  if (request.method !== "GET") return 405;
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return 426;

  const origin = request.headers.get("Origin");
  const allowed = url.pathname === "/v1/host"
    ? origin === "chrome-extension://ndkhhlnhjffloipdggeflbemeeibamem"
    : origin === "https://tools-staging.innosage.co" || origin === "https://staging.innosage-tools.pages.dev";
  if (!allowed) return 403;
  return networkKey(request.headers.get("CF-Connecting-IP")) ?? 403;
}

// No review window supplied, malformed or outside the one-day pilot: fail closed.
export function reviewCutoff(start, now) {
  if (typeof start !== "string" || !/^\d{13}$/.test(start)) return 0;
  const begin = Number(start);
  const until = begin + 86_400_000;
  return begin <= now && now < until ? until : 0;
}

export function deadline(peer) {
  const lifetime = peer.session ? 30 * 60_000 : 60_000;
  return Math.min(peer.start + lifetime, peer.last + 100_000, peer.reviewUntil ?? Infinity);
}

export function expiry(peer, now) {
  if (now < deadline(peer)) return null;
  if (now >= peer.reviewUntil) return [4004, "review complete"];
  if (!peer.session) return [4002, "no host"];
  if (now >= peer.start + 30 * 60_000) return [4004, "session expired"];
  return [4003, "idle"];
}
