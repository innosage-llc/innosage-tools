import { DurableObject } from 'cloudflare:workers';
import { networkGroup } from './network.mjs';

const stage = /^https:\/\/(?:tools-staging\.innosage\.co|[a-z0-9-]+\.innosage-tools\.pages\.dev)$/;
const local = /^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/;
const legacyPath = /^\/room\/([a-f0-9]{64})$/;
const publicKey = /^B[A-Za-z0-9+/]{86}=$/;
const encryptedEnvelope = /^[A-Za-z0-9+/]+={0,2}$/;
const peerId = /^[a-f0-9-]{36}$/;
const maxNearby = 12;

const send = (socket, message) => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
};

export class Room extends DurableObject {
  openSockets() {
    return this.ctx.getWebSockets().filter(socket => socket.readyState === WebSocket.OPEN);
  }

  fetch(request) {
    const path = new URL(request.url).pathname;
    const nearby = path === '/nearby/v3' || path === '/nearby/v4' || path === '/nearby/v5';
    const group = path !== '/nearby/v3' ? request.headers.get('X-Discovery-Group') : null;
    const peers = this.openSockets();
    if (peers.length >= (nearby ? maxNearby : 2)) return new Response('Discovery is full', { status: 409 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, nearby ? [crypto.randomUUID(), ...(group ? [group] : [])] : []);
    if (!nearby) send(server, { kind: 'ready', initiator: peers.length === 1 });
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket, data) {
    if (typeof data !== 'string' || data.length > 16384) return socket.close(1008, 'Invalid signaling envelope');
    const [id, group] = this.ctx.getTags(socket);
    if (!id) {
      if (!encryptedEnvelope.test(data)) return socket.close(1008, 'Invalid signaling envelope');
      send(this.openSockets().find(other => other !== socket), { kind: 'signal', data });
      return;
    }

    let message;
    try { message = JSON.parse(data); } catch { return socket.close(1008, 'Invalid signaling envelope'); }
    if (message?.kind === 'register' && !socket.deserializeAttachment() &&
        typeof message.key === 'string' && publicKey.test(message.key)) {
      const peers = this.openSockets().filter(other => other !== socket && other.deserializeAttachment());
      socket.serializeAttachment(message.key);
      const member = (target, sameEgress) => ({
        id: this.ctx.getTags(target)[0],
        key: target.deserializeAttachment(),
        sameEgress,
      });
      const matches = other => !group || this.ctx.getTags(other)[1] === group;
      send(socket, { kind: 'ready', id, peers: peers.map(other => member(other, matches(other))) });
      for (const other of peers) send(other, { kind: 'join', ...member(socket, matches(other)) });
      return;
    }
    if (message?.kind === 'signal' && socket.deserializeAttachment() && typeof message.to === 'string' && peerId.test(message.to) && message.to !== id &&
        typeof message.data === 'string' && encryptedEnvelope.test(message.data)) {
      const other = this.ctx.getWebSockets(message.to)[0];
      if (other?.deserializeAttachment()) send(other, { kind: 'signal', id, data: message.data });
      return;
    }
    socket.close(1008, 'Invalid signaling envelope');
  }

  webSocketClose(socket) {
    const [id] = this.ctx.getTags(socket);
    socket.close(1000);
    const peers = this.openSockets().filter(other => other !== socket);
    if (!id) send(peers[0], { kind: 'leave' });
    else if (socket.deserializeAttachment()) {
      for (const other of peers) if (other.deserializeAttachment()) send(other, { kind: 'leave', id });
    }
  }
}

const worker = {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/health') return new Response('ok', { headers: { 'X-Robots-Tag': 'noindex' } });
    const room = legacyPath.exec(path)?.[1];
    const nearby = path === '/nearby/v3' || path === '/nearby/v4' || path === '/nearby/v5';
    if ((!room && !nearby) || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Not found', { status: 404 });
    }
    const origin = request.headers.get('Origin') ?? '';
    const dev = env.LOCAL_TEST === '1' && local.test(origin);
    if (!stage.test(origin) && !dev) return new Response('Forbidden', { status: 403 });
    if (room) return env.ROOMS.getByName(room).fetch(request);
    const egress = dev ? request.headers.get('X-Test-Egress') : null;
    const group = networkGroup(egress ?? request.headers.get('CF-Connecting-IPv6') ?? request.headers.get('CF-Connecting-IP'));
    if (path === '/nearby/v3') {
      const scope = group ?? (dev ? 'loopback' : null);
      if (!scope) return new Response('Discovery unavailable', { status: 400 });
      return env.ROOMS.getByName(`nearby-v3:${scope}`).fetch(request);
    }
    // One small Free staging roster. Egress is an SDP privacy choice, never admission.
    const headers = new Headers(request.headers);
    headers.delete('X-Discovery-Group');
    const label = group ?? (dev ? 'loopback' : null);
    if (label) {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(label));
      headers.set('X-Discovery-Group', Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join(''));
    } else {
      headers.set('X-Discovery-Group', crypto.randomUUID());
    }
    return env.ROOMS.getByName(path === '/nearby/v5' ? 'nearby-v5-staging' : 'nearby-v4-staging').fetch(new Request(request, { headers }));
  },
};

export default worker;
