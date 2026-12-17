import { DurableObject } from "cloudflare:workers";
import { validSdp } from "../../lib/sidesend-sdp.mjs";
import { authorize, deadline, expiry, reviewCutoff } from "./protocol.mjs";

const badSignal = [1008, "invalid signal"];
const until = peer => Math.min(peer.start + 1_800_000, peer.reviewUntil);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const refuse = status => new Response(null, { status, headers: { "Cache-Control": "no-store" } });

const worker = {
  fetch(request, env) {
    const key = authorize(request);
    if (typeof key !== "string") return refuse(key);
    if (!reviewCutoff(env.REVIEW_START, Date.now())) return refuse(410);
    const room = env.ROOMS.get(env.ROOMS.idFromName(key));
    // Forward the validated role and coarse ingress address family, never an
    // address, prefix, cookie or original request header/body.
    return room.fetch(request.url, { headers: {
      Upgrade: "websocket", "SideSend-Family": key.startsWith("v4:") ? "IPv4" : "IPv6",
    } });
  },
};

export default worker;

// Socket attachments survive hibernation and die with the connection.
// No SDP, file data, names or IPs in attachments, storage or application logs.
// Only the next wakeup time is written via storage. State transitions are
// synchronous; the alarm is also backed up by expiry checks on each event.
export class DiscoveryRoom extends DurableObject {
  #joins = [];

  #peers() {
    return this.ctx.getWebSockets()
      .filter(ws => ws.readyState === WebSocket.OPEN)
      .map(ws => ({ ws, ...ws.deserializeAttachment() }));
  }

  #save({ ws, ...state }) {
    ws.serializeAttachment(state);
  }

  #send(peer, message) {
    try {
      peer.ws.send(JSON.stringify(message));
    } catch {
      this.#drop(peer, 4006, "disconnected");
    }
  }

  #depart(peer) {
    if (!peer.session) return;
    for (const other of this.#peers()) {
      if (other.session !== peer.session || other.role === peer.role) continue;
      if (peer.role === "host") this.#close(other, 4001, "host left");
      else this.#send(other, { t: "left", id: peer.id });
    }
  }

  #close(peer, code, reason) {
    // Avoid repeating 'left' on the later close event.
    peer.ws.serializeAttachment(null);
    peer.ws.close(code, reason);
  }

  #drop(peer, code, reason) {
    this.#close(peer, code, reason);
    this.#depart(peer);
  }

  #sweep(now) {
    const peers = this.#peers();
    let host = peers.find(p => p.role === "host");
    if (host) {
      const cause = expiry(host, now);
      if (cause) {
        this.#close(host, ...cause);
        host = undefined;
      }
    }
    const guests = [];
    for (const peer of peers) {
      if (peer.role !== "guest") continue;
      if (peer.session && peer.session !== host?.session) {
        this.#close(peer, 4001, "host left");
        continue;
      }
      const cause = expiry(peer, now);
      if (cause) this.#drop(peer, ...cause);
      else guests.push(peer);
    }
    return { host, guests };
  }

  #schedule() {
    const peers = this.#peers();
    if (peers.length) return this.ctx.storage.setAlarm(Math.min(...peers.map(deadline)));
  }

  async alarm() {
    this.#sweep(Date.now());
    await this.#schedule();
  }

  async fetch(request) {
    const now = Date.now();
    const reviewUntil = reviewCutoff(this.env.REVIEW_START, now);
    if (!reviewUntil) return refuse(410);
    const role = new URL(request.url).pathname === "/v1/host" ? "host" : "guest";
    const family = request.headers.get("SideSend-Family");
    if (family !== "IPv4" && family !== "IPv6") return refuse(403);
    // Per-egress burst limit, intentionally transient across object restarts.
    this.#joins = this.#joins.filter(time => now - time < 10_000);
    if (this.#joins.length >= 20) return refuse(429);
    this.#joins.push(now);

    let { host, guests } = this.#sweep(now);
    if (role === "host" && host) return refuse(409);
    if (role === "guest" && guests.length >= 8) return refuse(429);
    const [client, ws] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(ws);
    const peer = {
      ws, role, reviewUntil, id: crypto.randomUUID(), start: now, last: now,
      session: null, phase: "waiting", window: now, count: 0,
    };
    if (role === "host") {
      peer.session = peer.id;
      host = peer;
    } else {
      guests = [peer];
    }
    this.#save(peer);
    this.#send(peer, role === "host" ? { t: "ready", until: until(peer), family } : { t: "ready", id: peer.id, family });
    if (host) {
      for (const guest of guests) {
        guest.session = host.session;
        guest.start = host.start;
        guest.phase = "paired";
        this.#save(guest);
        this.#send(host, { t: "guest", id: guest.id });
      }
    }
    await this.#schedule();
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, raw) {
    const now = Date.now();
    const { host, guests } = this.#sweep(now);
    const peer = host?.ws === ws ? host : guests.find(g => g.ws === ws);
    if (!peer) return;
    if (typeof raw !== "string") return this.#drop(peer, 1003, "text only");
    if (raw.length > 16_384 || new TextEncoder().encode(raw).length > 16_384) {
      return this.#drop(peer, 1009, "too large");
    }
    if (now - peer.window >= 10_000) {
      peer.window = now;
      peer.count = 0;
    }
    if (++peer.count > (peer === host ? 20 : 5)) return this.#drop(peer, 4008, "rate limited");
    peer.last = now;
    this.#save(peer);

    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return this.#drop(peer, ...badSignal);
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return this.#drop(peer, ...badSignal);
    const size = Object.keys(msg).length;
    const { t, id, sdp } = msg;
    if (t === "ping" && size === 1) return this.#send(peer, { t: "pong" });
    if (peer === host && typeof id === "string" && uuid.test(id)) {
      const guest = guests.find(g => g.id === id && g.session === host.session);
      if (t === "kick" && size === 2) {
        if (guest) this.#drop(guest, 4005, "declined");
        return;
      }
      if (t === "offer" && size === 3 && typeof sdp === "string" && validSdp(sdp)) {
        if (!guest) return; // Guest may leave while host is gathering ICE.
        if (guest.phase !== "paired") return this.#drop(peer, ...badSignal);
        guest.phase = "offered";
        this.#save(guest);
        return this.#send(guest, { t: "offer", sdp, until: until(host) });
      }
    } else if (t === "answer" && size === 2 && host && peer.phase === "offered"
      && peer.session === host.session && typeof sdp === "string" && validSdp(sdp)) {
      peer.phase = "answered";
      this.#save(peer);
      return this.#send(host, { t: "answer", id: peer.id, sdp });
    }
    this.#drop(peer, ...badSignal);
  }

  webSocketClose(ws, code) {
    const state = ws.deserializeAttachment();
    if (state) this.#depart(state);
    if (state && code !== 1006) ws.close();
  }

  webSocketError(ws) {
    const state = ws.deserializeAttachment();
    if (state) this.#drop({ ws, ...state }, 4006, "disconnected");
  }
}
