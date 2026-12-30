import type { VideoClip } from './video-scissors.ts';

// Intervals always refer to the ORIGINAL media clock, never to the cut preview.
// The local editor uses [] for unchanged audio. Remote mute must be explicit.
export type AudioMute = 'all' | VideoClip[];
export const MAX_MUTE_RANGES = 20;
const MICROS = 1_000_000;

export function normalizeMute(mute: AudioMute, duration: number): AudioMute {
  if (mute === 'all') return mute;
  if (mute.length > MAX_MUTE_RANGES) throw new Error('Choose up to 20 mute ranges.');
  const sorted = mute.map(({ start, end }) => {
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > duration ||
        Math.round(start * MICROS) >= Math.round(end * MICROS)) {
      throw new Error('Each mute range needs a start and a later end within the original video.');
    }
    return { start: Math.round(start * MICROS) / MICROS, end: Math.round(end * MICROS) / MICROS };
  }).sort((a, b) => a.start - b.start);
  const merged: VideoClip[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push(range);
  }
  return merged;
}

export function sourceAudioFilter(mute: AudioMute): string {
  const origin = 'aresample=async=1:first_pts=0';
  if (mute === 'all') return origin + ',volume=0';
  if (!mute.length) return origin;
  // volume=...:enable evaluates per audio frame (e.g. 1024 samples), which
  // can leave the beginning of a word audible. Evaluate [start,end) per
  // sample on all channels, with integer cross-products to avoid float drift.
  const intervals = mute.map(({ start, end }) =>
    `gte(n*${MICROS},${Math.round(start * MICROS)}*s)*lt(n*${MICROS},${Math.round(end * MICROS)}*s)`);
  return `${origin},aeval=exprs='if(${intervals.join('+')},0,val(ch))':c=same`;
}
