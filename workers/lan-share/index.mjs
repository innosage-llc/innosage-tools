import { DurableObject } from 'cloudflare:workers';

const stage = /^https:\/\/(?:tools-staging\.innosage\.co|[a-z0-9-]+\.innosage-tools\.pages\.dev)$/;
const local = /^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/;
const roomPath = /^\/room\/([a-f0-9]{64})$/;
const encryptedEnvelope = /^[A-Za-z0-9+/]+={0,2}$/;
const send = (socket, message) => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
};

export class Room extends DurableObject {
  fetch() {
    const peers = this.ctx.getWebSockets().filter(socket => socket.readyState === WebSocket.OPEN);
    if (peers.length >= 2) return new Response('Room is full', { status: 409 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    send(server, { kind: 'ready', initiator: peers.length === 1 });
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket, data) {
    // Route opaque end-to-end encrypted signaling only. No application payloads.
    if (typeof data !== 'string' || data.length > 16100 || !encryptedEnvelope.test(data)) {
      socket.close(1008, 'Invalid signaling envelope');
      return;
    }
    send(this.ctx.getWebSockets().find(peer => peer !== socket && peer.readyState === WebSocket.OPEN), {
      kind: 'signal', data,
    });
  }

  webSocketClose(socket) {
    socket.close(1000);
    send(this.ctx.getWebSockets().find(peer => peer !== socket && peer.readyState === WebSocket.OPEN), { kind: 'leave' });
  }
}

const worker = {
  fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/health') return new Response('ok', { headers: { 'X-Robots-Tag': 'noindex' } });
    const room = roomPath.exec(path)?.[1];
    if (!room || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Not found', { status: 404 });
    }
    const origin = request.headers.get('Origin') ?? '';
    if (!stage.test(origin) && !(env.LOCAL_TEST === '1' && local.test(origin))) {
      return new Response('Forbidden', { status: 403 });
    }
    return env.ROOMS.getByName(room).fetch(request);
  },
};

export default worker;
