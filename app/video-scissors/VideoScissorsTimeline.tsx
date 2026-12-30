"use client";

import { useRef } from 'react';
import type { VideoClip } from '@/lib/video-scissors';

export interface TrackRegion extends VideoClip {
  index: number;
  label: string;
  accessibleName: string;
}

export function TimelineRuler({ time, duration, playing, onPlay, onSeek, clock }: {
  time: number; duration: number; playing: boolean;
  onPlay: () => void; onSeek: (value: number) => void; clock: (value: number) => string;
}) {
  return <div className="mb-1 flex min-w-0 items-center gap-2">
    <button type="button" onClick={onPlay} aria-label={playing ? 'Pause video' : 'Play video'}
      className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg bg-zinc-900 text-sm text-white hover:bg-zinc-700">
      <span aria-hidden="true">{playing ? 'Ⅱ' : '▶'}</span>
    </button>
    <div className="min-w-0 flex-1">
      <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-zinc-700">
        <label htmlFor="scissors-timeline" className="font-semibold">Original timeline</label>
        <span className="font-mono tabular-nums">{clock(time)}.{String(Math.floor((time % 1) * 10))} / {clock(duration)}</span>
      </div>
      <input id="scissors-timeline" type="range" min={0} max={duration} step="any" value={Math.min(duration, time)}
        onChange={event => onSeek(event.currentTarget.valueAsNumber)}
        aria-valuetext={`${time.toFixed(2)} seconds of ${duration.toFixed(2)} seconds`} className="block h-8 w-full cursor-pointer accent-zinc-900" />
    </div>
  </div>;
}

export function TimelineTrack({ kind, regions, duration, time, selected, enabled, empty, onTrack, onRegion, onBoundary }: {
  kind: 'video' | 'audio';
  regions: TrackRegion[];
  duration: number;
  time: number;
  selected: number | null;
  enabled: boolean;
  empty?: string;
  onTrack: () => void;
  onRegion: (index: number, time: number) => void;
  onBoundary?: (index: number, edge: 'start' | 'end', time: number) => void;
}) {
  const lane = useRef<HTMLDivElement>(null);
  // Freeze the ruler geometry for the gesture, not the element being resized.
  const drag = useRef<{ id: number; left: number; width: number; start: number; end: number } | null>(null);
  const title = kind === 'video' ? 'Video' : 'Audio';
  const audio = kind === 'audio';
  const setEdge = (region: Pick<TrackRegion, 'start' | 'end'>, index: number, edge: 'start' | 'end', value: number) => {
    const low = edge === 'start' ? 0 : region.start + .001;
    const high = edge === 'start' ? region.end - .001 : duration;
    if (high >= low) onBoundary?.(index, edge, Math.min(high, Math.max(low, Number(value.toFixed(3)))));
  };

  return <>
    <button type="button" aria-label={`Edit ${kind} track`} onClick={onTrack} disabled={!enabled && !audio}
      aria-pressed={selected !== null} className={`min-h-11 rounded-lg border border-transparent px-2 text-xs font-semibold text-zinc-700 disabled:text-zinc-500 ${audio ? 'aria-pressed:border-orange-600 aria-pressed:bg-orange-50' : 'aria-pressed:border-zinc-600 aria-pressed:bg-white'}`}>{title}</button>
    <div ref={lane} className={`relative h-11 rounded-lg border border-zinc-300 ${audio ? 'bg-white' : 'bg-zinc-200'}`}
      aria-label={`${title} track regions`} data-testid={audio ? 'mute-track' : 'video-track'}>
      {!regions.length && empty && <span className="absolute inset-y-0 left-1.5 flex items-center text-xs text-zinc-600">{empty}</span>}
      {regions.map((region) => {
        if (!Number.isFinite(region.start) || !Number.isFinite(region.end)) return null;
        const start = Math.max(0, Math.min(duration, region.start));
        const length = Math.max(0, Math.min(duration, region.end) - start);
        const active = selected === region.index;
        const hasHandles = active && !!onBoundary && enabled && length >= .002;
        return <div key={region.index}
          className={`absolute inset-y-0 rounded-md border ${active ? 'z-10' : ''} focus-within:z-20 ${audio
            ? active ? 'border-orange-700 bg-orange-700 text-white' : 'border-orange-500 bg-orange-100 text-orange-950'
            : active ? 'border-zinc-800 bg-zinc-700 text-white' : 'border-zinc-400 bg-zinc-100 text-zinc-800'}`}
          style={{left:`${start / duration * 100}%`,width:`${length / duration * 100}%`}}>
          <button type="button" disabled={!enabled} data-region aria-pressed={active} aria-label={region.accessibleName}
            onClick={() => onRegion(region.index,region.start)}
            className={`block h-full w-full select-none overflow-hidden whitespace-nowrap rounded-md text-left text-xs font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-70 ${hasHandles ? 'px-3' : 'px-1'}`}>
            {region.label}
          </button>
          {hasHandles && (['start','end'] as const).map(edge => <button key={edge} type="button"
            aria-label={`Resize ${kind} region ${region.index + 1} ${edge}`}
            title="Drag to resize, or use the left and right arrow keys"
            className={`absolute inset-y-1 w-3 touch-none cursor-ew-resize rounded border border-white bg-black/30 text-white focus-visible:outline-2 focus-visible:outline-offset-2 ${edge === 'start' ? 'left-0' : 'right-0'}`}
            onPointerDown={e => {
              const rect=lane.current?.getBoundingClientRect();
              if (!rect?.width || e.button !== 0) return;
              drag.current={id:e.pointerId,left:rect.left,width:rect.width,start:region.start,end:region.end};
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={e => {
              const d=drag.current;
              if (!d || d.id!==e.pointerId) return;
              setEdge(d,region.index,edge,(e.clientX-d.left)/d.width*duration);
            }}
            onLostPointerCapture={() => { drag.current=null; }}
            onKeyDown={e => {
              if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
              e.preventDefault();
              setEdge(region,region.index,edge,region[edge]+(e.key==='ArrowLeft'?-1:1)*(e.shiftKey?1:.1));
            }} />)}
        </div>;
      })}
      <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 z-30 border-l-2 border-zinc-900" style={{left:`${time / duration * 100}%`}} />
    </div>
  </>;
}
