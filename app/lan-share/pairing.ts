import QRCode from "qrcode";

export const iceServers: RTCIceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];
export const invitationLifetime = 5 * 60_000;
const maxSdpBytes = 16_384;
const maxQrLength = 1800;

export type Invitation = {
  id: string;
  expires: number;
  type: "offer" | "answer";
  sdp: string;
};

const pattern = /^IS1\.([oa])\.([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.(\d{13})\.([A-Za-z0-9+/]+={0,2})$/;

export async function invitationQr(invitation: Invitation) {
  const source = new Blob([invitation.sdp]).stream().pipeThrough(new CompressionStream("deflate"));
  const compressed = new Uint8Array(await new Response(source).arrayBuffer());
  const code = `IS1.${invitation.type === "offer" ? "o" : "a"}.${invitation.id}.${invitation.expires}.${btoa(String.fromCharCode(...compressed))}`;
  if (code.length > maxQrLength) throw new Error("配对信息太长，请重新生成二维码。");
  const errorCorrectionLevel = "L";
  const modules = QRCode.create(code, { errorCorrectionLevel }).modules.size + 8;
  const density = Math.min(window.devicePixelRatio || 1, 3);
  const displayWidth = Math.min(400, window.innerWidth - 40);
  const scale = Math.max(2, Math.floor(displayWidth * density / modules));
  const url = await QRCode.toDataURL(code, { errorCorrectionLevel, margin: 4, scale });
  return { size: Math.round(modules * scale / density), url };
}

export async function readInvitation(code: string): Promise<Invitation> {
  const match = code.length <= maxQrLength ? pattern.exec(code) : null;
  if (!match) throw new Error("这不是扫码互传的配对码。");
  const [, role, id, timestamp, packed] = match;
  const expires = Number(timestamp);
  if (expires < Date.now()) throw new Error("配对码已过期，请重新生成。");
  if (expires > Date.now() + invitationLifetime + 60_000) throw new Error("配对码时间无效。");

  const bytes = Uint8Array.from(atob(packed), c => c.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let sdp = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxSdpBytes) {
      await reader.cancel();
      throw new Error("配对信息无效。");
    }
    sdp += decoder.decode(value, { stream: true });
  }
  sdp += decoder.decode();
  const media = sdp.split(/\r?\n/).filter(line => line.startsWith("m="));
  if (media.length !== 1 || !/^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel$/.test(media[0]) ||
      /^a=candidate:.*\btyp relay\b/im.test(sdp)) {
    throw new Error("配对信息无效。");
  }
  return { id, expires, type: role === "o" ? "offer" : "answer", sdp };
}

export async function localSdp(pc: RTCPeerConnection, type: Invitation["type"], signal: AbortSignal) {
  await pc.setLocalDescription(type === "offer" ? await pc.createOffer() : await pc.createAnswer());
  await new Promise<void>(resolve => {
    if (pc.iceGatheringState === "complete" || signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", change);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const change = () => { if (pc.iceGatheringState === "complete") done(); };
    const timer = setTimeout(done, 6500);
    pc.addEventListener("icegatheringstatechange", change);
    signal.addEventListener("abort", done, { once: true });
  });
  signal.throwIfAborted();
  const sdp = pc.localDescription?.sdp;
  if (!sdp || !/^a=candidate:/m.test(sdp)) throw new Error("当前网络没有可用的连接地址。");
  return sdp;
}

export async function applyAnswer(pc: RTCPeerConnection, sdp: string, signal: AbortSignal) {
  const lines = sdp.split(/\r?\n/);
  const mapped = lines.filter(line => /^a=candidate:.*\btyp srflx\b/.test(line));
  const hasHost = (description: string) => /^a=candidate:.*\btyp host\b/m.test(description);
  if (!mapped.length || !hasHost(sdp) || !hasHost(pc.localDescription?.sdp ?? "")) {
    await pc.setRemoteDescription({ type: "answer", sdp });
    return;
  }
  // Give host candidates a brief head start while retaining the QR's mapped candidates for fallback.
  const hostFirst = lines.filter(line => !mapped.includes(line) && line !== "a=end-of-candidates").join("\r\n");
  await pc.setRemoteDescription({ type: "answer", sdp: hostFirst });
  await new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, 1200);
    signal.addEventListener("abort", done, { once: true });
    if (signal.aborted) done();
  });
  if (signal.aborted || pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") return;
  for (const line of mapped) {
    if (signal.aborted) return;
    await pc.addIceCandidate({ candidate: line.slice(2), sdpMLineIndex: 0 });
  }
}

export async function selectedRoute(pc: RTCPeerConnection) {
  const stats = await pc.getStats();
  let pair: RTCIceCandidatePairStats | undefined;
  stats.forEach(report => {
    if (report.type === "transport") pair = stats.get(report.selectedCandidatePairId);
  });
  if (!pair) return "";
  const endpoints = [stats.get(pair.localCandidateId)?.candidateType, stats.get(pair.remoteCandidateId)?.candidateType];
  if (endpoints.every(type => type === "host")) return "本地地址直连";
  if (endpoints.some(type => type === "srflx")) return "公网映射直连";
  if (endpoints.some(type => type === "prflx")) return "对端探测直连";
  return "";
}
