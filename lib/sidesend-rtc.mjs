import { localAddress, localDescription, validSdp } from './sidesend-sdp.mjs';

export const signaling = 'wss://innosage-sidesend-staging.innosage-draft.workers.dev/v1/';
export const guestName = id => '设备 ' + id.slice(0, 6).toUpperCase();
export const validId = id => typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);

export function packet(raw) {
  if (typeof raw !== 'string' || raw.length > 8192) return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value.t === 'string' ? value : null;
  } catch { return null; }
}

// The server sets the same absolute deadline for host and guests. Use a
// monotonic bound as well; a wall-clock rollback must not extend a lease.
// Recheck synchronously on each transfer: background tabs throttle timers.
export function roomLease(expired, { watchOffline = true } = {}) {
  let stop = false;
  let until = Date.now() + 1_800_000;
  let cutoff = performance.now() + 1_800_000;
  let wall = Date.now(), last = performance.now();
  let expiry = setTimeout(timeout, 1_800_000);
  const watcher = setInterval(live, 5000);
  document.addEventListener('visibilitychange', live);
  if (watchOffline) window.addEventListener('offline', timeout);

  function dispose() {
    stop = true;
    clearInterval(watcher);
    clearTimeout(expiry);
    document.removeEventListener('visibilitychange', live);
    if (watchOffline) window.removeEventListener('offline', timeout);
  }
  function timeout() {
    if (!stop) {
      dispose();
      expired();
    }
    return false;
  }
  function live() {
    if (stop) return false;
    if (Date.now() >= until || performance.now() >= cutoff ||
        Date.now() - wall >= 75_000 || performance.now() - last >= 75_000) return timeout();
    return true;
  }
  return {
    live, dispose, get until() { return until; },
    bind(end) {
      if (!Number.isSafeInteger(end) || end <= Date.now()) return timeout();
      if (!live()) return false;
      until = Math.min(until, end);
      const remaining = until - Date.now();
      cutoff = Math.min(cutoff, performance.now() + remaining);
      clearTimeout(expiry);
      expiry = setTimeout(timeout, remaining);
      return true;
    },
    pong() {
      if (!live()) return;
      last = performance.now();
      wall = Date.now();
    },
  };
}

export function selectedLocal(stats) {
  let pair;
  stats.forEach(stat => {
    if (stat.type === 'transport' && stat.selectedCandidatePairId) pair = stats.get(stat.selectedCandidatePairId);
  });
  if (!pair || pair.state !== 'succeeded') return false;
  // Browser privacy modes may hide an mDNS address in stats; both descriptions
  // were already restricted to private/obfuscated host candidates.
  return [pair.localCandidateId, pair.remoteCandidateId].every(id => {
    const candidate = stats.get(id);
    return candidate?.candidateType === 'host' && candidate.protocol === 'udp' &&
      candidate.networkType !== 'vpn' && (!candidate.address || localAddress(candidate.address));
  });
}

// A fixed label and bilateral route check precede all application messages.
// "scope" is an opaque one-use value issued by the introducer to both ends.
export function direct(scope, caller, ready, departed) {
  const pc = new RTCPeerConnection({ iceServers: [] });
  const stop = new AbortController();
  let channel, checking, connected = false, proof = false, done = false;
  const timer = setTimeout(() => fail('ice'), 22_000);

  function close() {
    if (done) return;
    done = true;
    clearTimeout(timer);
    clearInterval(checking);
    stop.abort();
    channel?.close();
    pc.close();
  }

  function fail(reason = 'channel') {
    if (done) return;
    close();
    departed(reason);
  }

  async function verify() {
    if (!selectedLocal(await pc.getStats())) throw new Error('not-direct');
  }

  function publish() {
    if (!done && proof && connected) {
      clearTimeout(timer);
      channel.onmessage = null;
      ready(channel);
    }
  }

  function attach(dc) {
    if (done || channel || dc.label !== 'sidesend-v1' || !dc.ordered || dc.maxRetransmits != null || dc.maxPacketLifeTime != null) {
      dc.close(); fail(); return;
    }
    channel = dc;
    dc.onclose = dc.onerror = () => fail();
    dc.onmessage = ({ data }) => {
      if (data !== 'hello:' + scope || proof) return fail();
      proof = true;
      publish();
    };
    dc.onopen = async () => {
      try {
        await verify();
        if (done) return;
        checking = setInterval(() => verify().catch(() => fail('route')), 5000);
        for (const event of ['selectedcandidatepairchange']) {
          pc.sctp?.transport.iceTransport.addEventListener(event, () => fail('route'), { once: true });
        }
        connected = true;
        dc.send('hello:' + scope);
        publish();
      } catch { fail('route'); }
    };
  }

  pc.onconnectionstatechange = () => {
    if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) fail('ice');
  };
  pc.ondatachannel = event => attach(event.channel);
  if (caller) attach(pc.createDataChannel('sidesend-v1'));

  let signaled = false;
  return {
    close,
    async signal(remote) {
      if (done || (remote && !validSdp(remote))) throw new Error('invalid-signal');
      if (caller && signaled && remote) {
        await pc.setRemoteDescription({ type: 'answer', sdp: remote });
        return '';
      }
      if (signaled || caller === Boolean(remote)) throw new Error('out-of-order');
      signaled = true;
      if (remote) await pc.setRemoteDescription({ type: 'offer', sdp: remote });
      await pc.setLocalDescription(caller ? await pc.createOffer() : await pc.createAnswer());
      if (pc.iceGatheringState !== 'complete') await new Promise(resolve => {
        const complete = () => {
          clearTimeout(expiry);
          pc.removeEventListener('icegatheringstatechange', changed);
          stop.signal.removeEventListener('abort', complete);
          resolve();
        };
        const changed = () => { if (pc.iceGatheringState === 'complete') complete(); };
        const expiry = setTimeout(complete, 4500);
        pc.addEventListener('icegatheringstatechange', changed);
        stop.signal.addEventListener('abort', complete);
        if (done || pc.iceGatheringState === 'complete') complete();
      });
      stop.signal.throwIfAborted();
      return localDescription(pc.localDescription.sdp);
    },
  };
}
