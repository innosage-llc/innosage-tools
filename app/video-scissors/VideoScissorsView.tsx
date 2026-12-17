"use client";

import { useRef, useState } from 'react';
import { MAX_MUTE_RANGES, type AudioMute } from '@/lib/video-scissors-audio';
import { FRAME_ONLY_MESSAGE, MUTE_ONLY_MESSAGE, VIDEO_SCISSORS_LIMITS, sourceTimeFromRendered, type SourceDiagnostics, type VideoClip } from '@/lib/video-scissors';
import { TimelineRuler, TimelineTrack } from './VideoScissorsTimeline';
import { ToolsLayout } from '@/components/ToolsLayout';
import {
  Scissors,
  Upload,
  FileVideo,
  Download,
  Undo2,
  Plus,
  Trash2,
  CheckCircle2,
  ShieldCheck,
  Loader2,
  Volume2,
  VolumeX,
} from 'lucide-react';

export interface VideoScissorsViewProps {
  remoteAvailable: boolean;
  frameOnly: boolean;
  diagnostics: SourceDiagnostics | null;
  canCut: boolean;
  canMute: boolean;
  frameUrl: string | null;
  frameTimeSeconds: number | null;
  onCapture: (timeSeconds: number) => void;
  onDownloadFrame: () => void;
  fileName: string | null;
  duration: number;
  originalUrl: string | null;
  previewUrl: string | null;
  segments: Array<{ start: number; end: number }>;
  mute: AudioMute;
  audioPending: boolean;
  videoPending: boolean;
  renderedSegments: VideoClip[];
  renderedCoverSeconds: number;
  onMuteChange: (mute: AudioMute) => void;
  busy: boolean;
  progress: number;
  status: string;
  error: string | null;
  canUndo: boolean;
  hasOutput: boolean;
  onSelect: (file: File) => void;
  onSegmentsChange: (segments: Array<{ start: number; end: number }>) => void;
  onCut: () => void;
  onCancel: () => void;
  onUndo: () => void;
  onDownload: () => void;
}

function clock(seconds: number): string {
  const whole = Math.floor(Math.max(0, seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

export default function VideoScissorsView({
  remoteAvailable,
  frameOnly, diagnostics, canCut, canMute, frameUrl, frameTimeSeconds, onCapture, onDownloadFrame,
  fileName,
  duration,
  originalUrl,
  previewUrl,
  segments,
  mute,
  audioPending,
  videoPending,
  renderedSegments,
  renderedCoverSeconds,
  onMuteChange,
  busy,
  progress,
  status,
  error,
  canUndo,
  hasOutput,
  onSelect,
  onSegmentsChange,
  onCut,
  onCancel,
  onUndo,
  onDownload,
}: VideoScissorsViewProps) {
  const [frameTime, setFrameTime] = useState('0');
  const previewRef = useRef<HTMLVideoElement>(null);
  const uploadRef = useRef<HTMLInputElement>(null);
  const [position, setPosition] = useState({ source: originalUrl, seconds: 0 });
  const [shownOriginalFor, showOriginalFor] = useState<string | null>(null);
  const [playingUrl, setPlayingUrl] = useState<string | null>(null);
  const [selectedTrack, setSelectedTrack] = useState<'video' | 'audio'>('audio');
  const [videoIndex, selectVideo] = useState(0);
  const [audioIndex, selectAudio] = useState(0);
  const pendingPosition = useRef<number | null>(null);
  const playhead = position.source === originalUrl ? position.seconds : 0;
  const isEditedPreview = Boolean(previewUrl && shownOriginalFor !== previewUrl);
  const activePreviewSrc = isEditedPreview ? previewUrl : originalUrl;
  const playing = Boolean(activePreviewSrc && playingUrl === activePreviewSrc);
  const rememberPosition = (seconds: number) => setPosition({ source: originalUrl, seconds });
  const seekOriginal = (seconds: number) => {
    if (!duration || !Number.isFinite(seconds)) return;
    const target = Number(Math.min(duration, Math.max(0, seconds)).toFixed(3));
    rememberPosition(target);
    if (isEditedPreview) {
      pendingPosition.current = target;
      showOriginalFor(previewUrl);
    } else if (previewRef.current?.readyState) {
      previewRef.current.pause();
      previewRef.current.currentTime = target;
    } else {
      pendingPosition.current = target;
    }
  };

  const ranges = mute === 'all' ? [] : mute;
  const muting = mute === 'all' || ranges.length > 0;
  const changesPending = audioPending || videoPending;
  const actionLabel = !segments.length
    ? (videoPending ? (muting ? 'Restore full video with mute' : 'Restore full video') : muting ? 'Apply mute' : 'Restore audio')
    : muting ? 'Cut & mute' : 'Cut Video';
  const plannedOutputDuration = !segments.length ? duration : segments.reduce((sum, seg) => {
    const length = seg.end > seg.start ? seg.end - seg.start : 0;
    return sum + length;
  }, 0);

  const bands = (mute === 'all' ? [{ start: 0, end: duration }] : ranges)
    .map((range, sourceIndex) => ({ ...range, sourceIndex }))
    .filter(({ start, end }) => Number.isFinite(start) && Number.isFinite(end) && end > start && duration > 0);
  const hasVideo = Boolean(fileName && duration > 0);
  const currentVideo = Math.max(0, Math.min(videoIndex, segments.length - 1));
  const currentAudio = Math.max(0, Math.min(audioIndex, ranges.length - 1));
  const clipAtPlayhead = segments[currentVideo] ?? { start: 0, end: duration };
  const muteAtPlayhead = mute === 'all' ? { start: 0, end: duration } : ranges[currentAudio];
  const markTime = Number(playhead.toFixed(3));
  const within = (range: { start: number; end: number } | undefined) =>
    !!range && markTime > range.start && markTime < range.end;
  const availableVideoSplit = canCut && !busy && segments.length < VIDEO_SCISSORS_LIMITS.maxClips && within(clipAtPlayhead);
  const availableAudioSplit = canMute && !busy && ranges.length < MAX_MUTE_RANGES && within(muteAtPlayhead);
  const splitVideo = () => {
    if (!availableVideoSplit) return;
    const pair = [{ start: clipAtPlayhead.start, end: markTime }, { start: markTime, end: clipAtPlayhead.end }];
    onSegmentsChange(segments.length ? segments.flatMap((item, index) => index === currentVideo ? pair : [item]) : pair);
    selectVideo(currentVideo + 1);
    setSelectedTrack('video');
  };
  const splitAudio = () => {
    if (!availableAudioSplit || !muteAtPlayhead) return;
    const pair = [{ start: muteAtPlayhead.start, end: markTime }, { start: markTime, end: muteAtPlayhead.end }];
    onMuteChange(mute === 'all' ? pair : ranges.flatMap((item, index) => index === currentAudio ? pair : [item]));
    selectAudio(currentAudio + 1);
    setSelectedTrack('audio');
  };
  const chooseVideoTrack = () => { if (canCut) setSelectedTrack('video'); };
  const audioPanel = selectedTrack === 'audio' || !canCut;
  const canApply = !busy && changesPending && (segments.length ? canCut : canMute);
  const canDownload = hasOutput && !busy && !changesPending;
  const starterRange = () => {
    const start = Math.max(0, Math.min(duration - 1, playhead));
    return { start: Number(start.toFixed(3)), end: Math.min(duration, Number((start + 1).toFixed(3))) };
  };
  const editBoundary = (index: number, field: 'start' | 'end', value: number) => {
    onMuteChange(ranges.map((item, i) => i === index ? { ...item, [field]: value } : item));
  };
  const handleSegmentChange = (index: number, field: 'start' | 'end', valStr: string) => {
    if (busy || !canCut) return;
    const parsed = parseFloat(valStr);
    const safeVal = Number.isFinite(parsed) ? parsed : 0;
    const updated = segments.map((seg, i) =>
      i === index ? { ...seg, [field]: safeVal } : seg
    );
    onSegmentsChange(updated);
  };

  const handleAddSegment = () => {
    if (busy || !canCut) return;
    const lastEnd = segments.length > 0 ? segments[segments.length - 1].end : Math.min(playhead, Math.max(0, duration - 1));
    const newStart = duration > 0 ? Math.min(lastEnd, Math.max(0, duration - 1)) : lastEnd;
    const defaultStep = 5;
    const newEnd = duration > 0 ? Math.min(newStart + defaultStep, duration) : newStart + defaultStep;
    if (segments.length >= VIDEO_SCISSORS_LIMITS.maxClips) return;
    onSegmentsChange([
      ...segments,
      { start: Number(newStart.toFixed(3)), end: duration > 0 ? Math.min(duration, Number(newEnd.toFixed(3))) : Number(newEnd.toFixed(3)) },
    ]);
    selectVideo(segments.length);
    setSelectedTrack('video');
  };

  const handleRemoveSegment = (index: number) => {
    if (busy || !canCut) return;
    onSegmentsChange(segments.filter((_, i) => i !== index));
  };

  const normalizedProgress =
    progress <= 1 && progress > 0
      ? Math.round(progress * 100)
      : Math.round(Math.min(100, Math.max(0, progress)));

  return (
    <ToolsLayout compactDesktop>
      <div className="mx-auto max-w-6xl space-y-4 px-1 py-2 sm:px-4 md:space-y-5 md:px-6 md:py-6">
        <header className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <p className={`mb-1 text-xs font-semibold uppercase tracking-wider text-zinc-600 ${hasVideo ? 'hidden sm:block' : ''}`}>Local video tool</p>
            <h1 className="text-2xl font-bold tracking-tight text-zinc-900 md:text-4xl">Video Scissors</h1>
            <p className={`mt-1 text-sm text-zinc-600 ${hasVideo ? 'hidden sm:block' : ''}`}>Mute all or part of a video without cutting the picture.</p>
          </div>
          <p className={`items-center gap-1.5 rounded-full border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-700 ${hasVideo ? 'hidden sm:inline-flex' : 'inline-flex'}`}>
            <ShieldCheck size={15} className="text-emerald-700" aria-hidden="true" /> Files stay on this device
          </p>
        </header>

        <div className={fileName ? 'rounded-xl border border-zinc-200 bg-white p-3 sm:p-4' : 'rounded-2xl border-2 border-dashed border-zinc-300 bg-zinc-50 p-7 text-center sm:p-12'}>
          <input ref={uploadRef} id="video-scissors-upload" type="file" accept=".mp4,.mov,video/mp4,video/quicktime" disabled={busy}
            hidden aria-label="Select source video"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) {
                pendingPosition.current = null;
                showOriginalFor(null);
                setFrameTime('0');
                setSelectedTrack('audio');
                selectVideo(0);
                selectAudio(0);
                onSelect(file);
              }
              e.target.value = '';
            }}
          />
          {fileName ? <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-2 text-sm font-semibold text-zinc-900">
              <FileVideo size={18} className="shrink-0 text-orange-700" aria-hidden="true" /><span className="break-all">{fileName}</span>
            </span>
            <button type="button" onClick={() => uploadRef.current?.click()} disabled={busy} className="min-h-11 rounded-lg border border-zinc-300 px-3 text-sm font-semibold text-zinc-900 disabled:opacity-50">Change video</button>
          </div> : <>
            <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-orange-100 text-orange-800"><Upload size={22} aria-hidden="true" /></div>
            <h2 className="mb-2 text-xl font-bold text-zinc-900">Start with a video</h2>
            <p className="mb-5 text-sm text-zinc-600">Choose an MP4 or MOV, then select which parts should be silent.</p>
            <button type="button" onClick={() => uploadRef.current?.click()} disabled={busy} className="min-h-11 rounded-lg bg-orange-700 px-5 text-sm font-semibold text-white">Choose MP4 or MOV</button>
            <div className="mt-4">
              <a href="/tools/video-scissors/demo.mp4" download="demo.mp4" className="text-sm font-medium text-zinc-700 underline underline-offset-4">Download synthetic 60-second sample MP4</a>
            </div>
          </>}
        </div>

        <section aria-busy={busy} className={`grid min-w-0 gap-4 ${hasVideo ? 'lg:grid-cols-[minmax(0,5fr)_minmax(0,3fr)] lg:items-start' : ''}`}>
          {hasVideo && <section className="min-w-0 space-y-3 rounded-2xl border border-zinc-200 bg-white p-3 sm:p-4" aria-label="Preview and timeline">
            <div className="flex min-h-10 flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-bold text-zinc-900">Preview</h2>
              {previewUrl ? <div aria-label="Preview source" role="group" className="flex gap-1 rounded-lg bg-zinc-100 p-1 text-sm">
                <button type="button" aria-pressed={!isEditedPreview} onClick={() => seekOriginal(playhead)}
                  className="min-h-9 rounded-md px-2.5 aria-pressed:bg-white aria-pressed:font-semibold aria-pressed:shadow-sm">Original</button>
                <button type="button" aria-pressed={isEditedPreview} onClick={() => { pendingPosition.current = null; showOriginalFor(null); }}
                  className="min-h-9 rounded-md px-2.5 aria-pressed:bg-white aria-pressed:font-semibold aria-pressed:shadow-sm">{changesPending ? 'Last render' : 'Edited'}</button>
              </div> : <span className="rounded-full bg-zinc-100 px-2.5 py-1 text-xs font-medium text-zinc-700">Original</span>}
            </div>
            <div className="overflow-hidden rounded-xl bg-zinc-950">
              <video ref={previewRef} key={activePreviewSrc} src={activePreviewSrc || undefined} controls playsInline preload="metadata"
                className="mx-auto block max-h-[min(35svh,13rem)] min-h-28 sm:max-h-[min(44vh,21rem)] w-full object-contain"
                aria-label={isEditedPreview ? 'Edited video preview' : 'Original video preview'}
                onPlay={() => setPlayingUrl(activePreviewSrc)} onPause={() => setPlayingUrl(null)} onEnded={() => setPlayingUrl(null)}
                onLoadedMetadata={event => {
                  if (isEditedPreview) {
                    rememberPosition(Math.min(duration, sourceTimeFromRendered(event.currentTarget.currentTime, renderedSegments, renderedCoverSeconds)));
                  } else if (pendingPosition.current !== null) {
                    event.currentTarget.currentTime = pendingPosition.current;
                    pendingPosition.current = null;
                  }
                }}
                onTimeUpdate={event => {
                  const now = event.currentTarget.currentTime;
                  rememberPosition(isEditedPreview ? Math.min(duration, sourceTimeFromRendered(now, renderedSegments, renderedCoverSeconds)) : now);
                }}>
                Your browser does not support video preview.
              </video>
            </div>

            <div className="rounded-xl bg-zinc-50 px-3 py-3">
              <TimelineRuler time={playhead} duration={duration} playing={playing} clock={clock} onSeek={seekOriginal}
                onPlay={() => {
                  const v = previewRef.current;
                  if (v?.paused) { void v.play().catch(() => setPlayingUrl(null)); }
                  else v?.pause();
                }} />
              <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-1.5" aria-label="Editable video and audio tracks">
                <TimelineTrack kind="video" duration={duration} time={playhead} enabled={canCut}
                  selected={!audioPanel ? currentVideo : null} onTrack={chooseVideoTrack}
                  onRegion={(index, time) => { selectVideo(index); setSelectedTrack('video'); seekOriginal(time); }}
                  onBoundary={segments.length && !busy ? (index, edge, value) => handleSegmentChange(index,edge,String(value)) : undefined}
                  regions={(segments.length ? segments : [{start:0,end:duration}]).map((clip,index) => ({ ...clip, index,
                    label:segments.length ? `Clip ${index + 1}` : 'Full video',
                    accessibleName:segments.length ? `Select video clip ${index + 1}` : 'Select original video' }))} />
                <TimelineTrack kind="audio" duration={duration} time={playhead} enabled={canMute}
                  selected={audioPanel ? currentAudio : null} onTrack={() => setSelectedTrack('audio')}
                  empty={canMute ? 'Original sound' : 'No editable audio'}
                  onRegion={(index,time) => { selectAudio(index); setSelectedTrack('audio'); seekOriginal(time); }}
                  onBoundary={ranges.length && !busy ? editBoundary : undefined}
                  regions={bands.map(band => ({...band,index:band.sourceIndex,label:mute === 'all' ? 'Muted' : String(band.sourceIndex + 1),
                    accessibleName:mute === 'all' ? 'Select whole-track mute' : `Select mute region ${band.sourceIndex + 1}`}))} />
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {canCut && <button type="button" aria-label="Split selected video clip at playhead" disabled={!availableVideoSplit} onClick={splitVideo}
                  className="min-h-10 rounded-md border border-zinc-300 bg-white px-2 text-xs font-semibold text-zinc-800 disabled:opacity-45">Split video</button>}
                {canMute && <button type="button" aria-label="Split selected mute region at playhead" disabled={!availableAudioSplit} onClick={splitAudio}
                  className="min-h-10 rounded-md border border-zinc-300 bg-white px-2 text-xs font-semibold text-zinc-800 disabled:opacity-45">Split mute region</button>}
                {canMute && <button type="button" aria-label={mute === 'all' ? 'Keep audio on whole track' : 'Mute entire audio track'}
                  onClick={() => { setSelectedTrack('audio'); selectAudio(0); onMuteChange(mute === 'all' ? [] : 'all'); }} disabled={busy}
                  className="min-h-10 rounded-md border border-zinc-300 bg-white px-2 text-xs font-semibold text-zinc-800 disabled:opacity-45">
                  {mute === 'all' ? 'Unmute track' : 'Mute track'}
                </button>}
              </div>
              <p className="mt-1.5 text-xs text-zinc-600">{muting ? 'Orange = scheduled silence.' : 'Select a track or a region to edit it.'} {isEditedPreview && 'Playhead shows source time. Scrubbing here switches to the original.'}</p>
            </div>
          </section>}
          <div className="min-w-0 space-y-3">
            {hasVideo && <section className="rounded-2xl border border-zinc-200 bg-white p-4 sm:p-5" aria-label="Edit tracks and export">
              {canMute ? <fieldset hidden={!audioPanel} disabled={busy} className="min-w-0 space-y-3">
                <legend className="mb-1 flex items-center gap-2 text-lg font-bold text-zinc-900"><Volume2 size={19} aria-hidden="true" /> Audio</legend>
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <p className="text-sm text-zinc-600">{segments.length ? 'Silence applies inside the clips you keep.' : 'Remove sound without shortening the video.'}</p>
                  {muting && <button type="button" onClick={() => onMuteChange([])} className="min-h-10 rounded-md px-1 text-xs font-semibold text-zinc-800 underline underline-offset-2">Reset mute</button>}
                </div>
                <div className="grid grid-cols-3 gap-1.5 sm:gap-2">
                  {(['Keep audio', 'Mute all', 'Mute ranges'] as const).map((label) => (
                    <label key={label} className="flex min-h-12 cursor-pointer items-center justify-center gap-1 rounded-lg border border-zinc-300 px-1 py-1 text-center text-xs font-semibold leading-tight text-zinc-700 has-checked:border-orange-600 has-checked:bg-orange-50 has-checked:text-orange-900 has-disabled:opacity-50">
                      <input type="radio" name="mute-mode" className="h-3.5 w-3.5 shrink-0 accent-orange-700"
                        checked={label === 'Keep audio' ? !muting : label === 'Mute all' ? mute === 'all' : ranges.length > 0}
                        onChange={() => { selectAudio(0); onMuteChange(label === 'Keep audio' ? [] : label === 'Mute all' ? 'all' : [starterRange()]); }} />
                      {label}
                    </label>
                  ))}
                </div>
                {ranges.map((range, index) => (
                  <section key={index} className={`space-y-2 rounded-xl border bg-zinc-50 p-2.5 ${index === currentAudio ? 'border-orange-500' : 'border-zinc-200'}`} aria-label={`Mute range ${index + 1}`} onFocus={() => selectAudio(index)}>
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <p className="text-xs font-semibold text-zinc-800">Range {index + 1}</p>
                      <div className="flex items-center gap-1">
                        <button type="button" className="min-h-10 rounded-md px-2 text-xs font-semibold text-zinc-700 underline underline-offset-2" onClick={() => seekOriginal(range.start)} disabled={!Number.isFinite(range.start)}>Go to start</button>
                        <button type="button" aria-label={`Remove mute range ${index + 1}`} className="min-h-10 min-w-10 rounded-md px-2 text-zinc-700 hover:text-red-700" onClick={() => onMuteChange(ranges.filter((_, i) => i !== index))}><Trash2 size={16} aria-hidden="true" /></button>
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      {(['start', 'end'] as const).map((field) => (
                        <div key={field} className="min-w-0">
                          <label className="text-xs font-medium text-zinc-700">
                            {field === 'start' ? 'Start' : 'End'} (s)
                            <input type="number" step="any" min={0} max={duration}
                              aria-label={`Mute ${index + 1} ${field} seconds`}
                              className="mt-1 block h-11 w-full rounded-lg border border-zinc-300 bg-white px-2 font-mono text-base"
                              value={Number.isFinite(range[field]) ? range[field] : ''}
                              onChange={e => editBoundary(index, field, e.target.valueAsNumber)} />
                          </label>
                          <button type="button" className="min-h-10 rounded-md text-left text-xs font-semibold text-zinc-800 underline underline-offset-2"
                            aria-label={`Set mute range ${index + 1} ${field} at playhead`}
                            onClick={() => editBoundary(index, field, Number(playhead.toFixed(3)))}>Use playhead</button>
                        </div>
                      ))}
                    </div>
                    {(!Number.isFinite(range.start) || !Number.isFinite(range.end) || range.start < 0 || range.end > duration || range.end <= range.start) &&
                      <p className="text-xs text-red-800">Choose a valid start and a later end within the original video.</p>}
                  </section>
                ))}
                {ranges.length > 0 && <button type="button" className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-zinc-300 px-3 text-sm font-semibold text-zinc-800 disabled:opacity-50"
                  disabled={ranges.length >= MAX_MUTE_RANGES} onClick={() => { selectAudio(ranges.length); onMuteChange([...ranges, starterRange()]); }}>
                  <Plus size={16} aria-hidden="true" /> Add mute range
                </button>}
              </fieldset> : <div className="rounded-xl border border-orange-200 bg-orange-50 px-3 py-2.5 text-sm text-orange-950">
                <div className="flex items-center gap-2 font-bold"><VolumeX size={17} aria-hidden="true" /> Muting unavailable</div>
                <p className="mt-1">{diagnostics?.blocked ?? 'This source is available for preview and PNG export only.'}</p>
              </div>}

              {!audioPanel && canCut && <section className="space-y-4" aria-label="Video track editor">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold text-zinc-900 flex items-center">
                  Video
                </h2>
                <p className="text-xs text-zinc-500 mt-0.5">
                  Keep selected parts of the original. Clips export in the order shown.
                </p>
              </div>

              <button
                type="button"
                onClick={handleAddSegment}
                disabled={busy || !canCut || segments.length >= VIDEO_SCISSORS_LIMITS.maxClips}
                aria-label="Add clip segment"
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold bg-zinc-900 hover:bg-zinc-800 text-white transition-colors disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
              >
                <Plus size={14} />
                <span>Add Clip</span>
              </button>
            </div>

            {segments.length === 0 ? (
              <div className="p-8 border border-dashed border-zinc-200 rounded-2xl text-center space-y-2 bg-zinc-50/50">
                <Scissors className="w-8 h-8 text-zinc-400 mx-auto" />
                <p className="text-sm font-medium text-zinc-700">No clips planned yet</p>
                <p className="text-xs text-zinc-600">Add a clip to mark what to keep, or split the full video at the playhead.</p>
              </div>
            ) : (
              <div className="space-y-2.5">
                {segments.map((seg, index) => {
                  const segLength = seg.end > seg.start ? seg.end - seg.start : 0;
                  const isInvalid = seg.end <= seg.start;
                  return (
                    <div
                      key={index}
                      className={`p-3.5 rounded-xl border transition-all flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 ${
                        isInvalid
                          ? 'bg-amber-50/50 border-amber-200'
                          : 'bg-white border-zinc-200 hover:border-zinc-300'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <span className="w-7 h-7 rounded-lg bg-orange-100 text-orange-700 font-mono text-xs font-bold flex items-center justify-center shrink-0">
                          #{index + 1}
                        </span>
                        <span className="text-xs font-semibold text-zinc-700 hidden sm:inline">
                          Clip {index + 1}
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-3 flex-1 sm:justify-center">
                        <div className="flex items-center gap-1.5">
                          <label
                            htmlFor={`clip-${index}-start`}
                            className="text-xs font-medium text-zinc-500"
                          >
                            Start:
                          </label>
                          <div className="relative">
                            <input
                              id={`clip-${index}-start`}
                              type="number"
                              step="0.1"
                              min="0"
                              max={duration > 0 ? duration : undefined}
                              value={seg.start}
                              disabled={busy || !canCut}
                              onChange={(e) => handleSegmentChange(index, 'start', e.target.value)}
                              aria-label={`Clip ${index + 1} start time in seconds`}
                              className="w-24 px-2 py-1.5 text-sm font-mono rounded-lg border border-zinc-300 bg-white text-zinc-900 focus:outline-none focus:ring-2 focus:ring-orange-500 disabled:bg-zinc-100 disabled:text-zinc-400"
                            />
                            <span className="text-[10px] text-zinc-400 absolute right-2 top-2 pointer-events-none">
                              s
                            </span>
                          </div>
                        </div>

                        <span className="text-zinc-300 font-bold">→</span>

                        <div className="flex items-center gap-1.5">
                          <label
                            htmlFor={`clip-${index}-end`}
                            className="text-xs font-medium text-zinc-500"
                          >
                            End:
                          </label>
                          <div className="relative">
                            <input
                              id={`clip-${index}-end`}
                              type="number"
                              step="0.1"
                              min="0"
                              max={duration > 0 ? duration : undefined}
                              value={seg.end}
                              disabled={busy || !canCut}
                              onChange={(e) => handleSegmentChange(index, 'end', e.target.value)}
                              aria-label={`Clip ${index + 1} end time in seconds`}
                              className="w-24 px-2 py-1.5 text-sm font-mono rounded-lg border border-zinc-300 bg-white text-zinc-900 focus:outline-none focus:ring-2 focus:ring-orange-500 disabled:bg-zinc-100 disabled:text-zinc-400"
                            />
                            <span className="text-[10px] text-zinc-400 absolute right-2 top-2 pointer-events-none">
                              s
                            </span>
                          </div>
                        </div>

                        <div className="text-xs font-mono text-zinc-600 bg-zinc-100 px-2.5 py-1 rounded-md">
                          Length: <strong className="text-zinc-900">{segLength.toFixed(1)}s</strong>
                        </div>
                      </div>

                      <div className="flex items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => handleRemoveSegment(index)}
                          disabled={busy || !canCut}
                          aria-label={`Remove clip ${index + 1}`}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium text-red-600 hover:bg-red-50 hover:text-red-700 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <Trash2 size={14} />
                          <span>Remove</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
                {segments.length > 0 && <div className="flex flex-wrap gap-2">
                  <button type="button" disabled={busy} onClick={() => handleSegmentChange(currentVideo,'start',String(markTime))}
                    className="min-h-10 rounded-lg border border-zinc-300 px-2.5 text-xs font-semibold text-zinc-800">Clip {currentVideo + 1} start at playhead</button>
                  <button type="button" disabled={busy} onClick={() => handleSegmentChange(currentVideo,'end',String(markTime))}
                    className="min-h-10 rounded-lg border border-zinc-300 px-2.5 text-xs font-semibold text-zinc-800">Clip {currentVideo + 1} end at playhead</button>
                  <button type="button" disabled={busy} onClick={() => { onSegmentsChange([]); selectVideo(0); }}
                    className="min-h-10 rounded-lg px-2.5 text-xs font-semibold text-zinc-800 underline underline-offset-2">Keep full video</button>
                </div>}
              </section>}
              {canMute && !canCut && <p className="mt-3 text-xs text-zinc-700">{MUTE_ONLY_MESSAGE}</p>}
              {canMute && <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-zinc-200 pt-3">
                {changesPending && !busy && <p className="w-full text-xs font-medium text-orange-900" role="note">Changes not applied. Render the current edit before downloading.</p>}
                {canDownload && <p className="flex w-full items-center gap-1.5 text-xs font-semibold text-emerald-800"><CheckCircle2 size={14} aria-hidden="true" /> Ready to download</p>}
                {(changesPending || segments.length > 0 || muting) && <button type="button" onClick={onCut} disabled={!canApply} aria-label={actionLabel === 'Cut Video' ? 'Cut video segments' : actionLabel}
                  className="min-h-11 rounded-lg bg-orange-700 px-3 text-sm font-semibold text-white enabled:hover:bg-orange-800 disabled:opacity-45">
                  {busy ? 'Processing…' : actionLabel}
                </button>}
                <button type="button" onClick={onDownload} disabled={!canDownload} aria-label="Download MP4"
                  className={`inline-flex min-h-11 items-center gap-1.5 rounded-lg px-3 text-sm font-semibold ${canDownload ? 'bg-emerald-700 text-white hover:bg-emerald-800' : 'border border-zinc-200 text-zinc-600 disabled:opacity-50'}`}>
                  <Download size={15} aria-hidden="true" /> Download MP4
                </button>
                {canUndo && <button type="button" onClick={onUndo} disabled={busy} aria-label="Undo cut and restore previous plan" className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-zinc-300 px-3 text-sm font-semibold text-zinc-800"><Undo2 size={15} aria-hidden="true" />Undo</button>}
                <p className="w-full text-xs text-zinc-600">Planned length: {clock(plannedOutputDuration)}{segments.length ? ' · trimmed' : ' · full video'}</p>
              </div>}
            </section>}

            {(busy || status) && <div role="status" aria-live="polite" className="rounded-xl border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm text-zinc-700">
              <span className="inline-flex items-center gap-2">{busy && <Loader2 size={15} className="animate-spin" aria-hidden="true" />}{status || 'Processing locally…'}</span>
              {busy && <div className="mt-2 flex items-center gap-2">
                <progress max={100} value={normalizedProgress} aria-label="Local processing progress" className="h-2 w-full accent-orange-700" />
                <button type="button" onClick={onCancel} aria-label="Cancel processing" className="min-h-10 rounded-lg border border-zinc-300 bg-white px-3 text-sm font-semibold">Cancel</button>
              </div>}
            </div>}
            {error && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-900">{error}</div>}
            {frameOnly && !diagnostics?.blocked && <p className="rounded-xl bg-orange-50 p-3 text-sm text-orange-900">{FRAME_ONLY_MESSAGE}</p>}
          {diagnostics && <details open={!canMute} className="min-w-0 rounded-xl border border-zinc-200 bg-zinc-50 p-3 text-sm text-zinc-800">
            <summary className="cursor-pointer font-semibold">Source details · checked locally</summary>
            {diagnostics.blocked && <p className="mt-2 font-medium text-orange-900">Why muting is unavailable: {diagnostics.blocked}</p>}
            <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
              <dt>Container</dt><dd>{diagnostics.container ?? 'Not detected'}</dd>
              <dt>Video</dt><dd>{diagnostics.video?.toUpperCase() ?? 'Not detected'}{diagnostics.codecTag ? ` · ${diagnostics.codecTag}` : ''}{diagnostics.pixelFormat ? ` · ${diagnostics.pixelFormat}` : ''}{diagnostics.bitDepth ? ` · ${diagnostics.bitDepth}-bit` : ''}{diagnostics.color ? ` · ${diagnostics.color}` : ''}</dd>
              <dt>Audio</dt><dd>{diagnostics.audio ?? 'Not detected'}{diagnostics.tracks ? ` · ${diagnostics.tracks.audio} track${diagnostics.tracks.audio === 1 ? '' : 's'}` : ''}</dd>
              <dt>Resolution</dt><dd>{diagnostics.width && diagnostics.height ? `${diagnostics.width} × ${diagnostics.height}` : 'Not detected'}{diagnostics.fps ? ` · ${diagnostics.fps} fps` : ''}</dd>
              <dt>Length/size</dt><dd>{diagnostics.duration ? `${diagnostics.duration.toFixed(2)} s · ` : ''}{(diagnostics.bytes / 1_000_000).toFixed(2)} MB</dd>
            </dl>
            <p className="mt-2 text-xs text-zinc-600">100 MB and 300 seconds maximum. Cut up to 1080p/30 fps. Compatible MOV can mute without cutting up to 4096 × 2160 pixels (or portrait equivalent) and 60 fps.</p>
          </details>}

          </div>
        </section>
        {hasVideo && <section aria-label="Other editing tools">
          <details className="mt-3 space-y-3 rounded-xl border border-zinc-200 p-4">
            <summary className="cursor-pointer font-semibold text-zinc-900">Export PNG frame · optional</summary>
            <p className="text-sm text-zinc-600">Capture from the original source, even after cutting. Enter seconds or scrub the original preview. PNG stays in this browser; no ChatGPT connection needed.</p>
            <div className="flex flex-wrap items-center gap-3">
              <label htmlFor="frame-time">Original-source time (seconds)</label>
              <input id="frame-time" type="number" min="0" max={duration || undefined} step="0.001"
                value={frameTime} onChange={e => setFrameTime(e.target.value)} disabled={busy}
                className="w-28 p-2 border rounded-lg" />
              <button type="button" disabled={busy || !duration || isEditedPreview} className="p-2 border rounded-lg disabled:opacity-40"
                onClick={() => {
                  const video = previewRef.current;
                  if (video) setFrameTime(String(video.currentTime));
                }}>Use Original Preview Time</button>
              <button type="button" onClick={() => onCapture(frameTime.trim() ? Number(frameTime) : NaN)} disabled={busy || !duration}
                className="p-2 rounded-lg bg-orange-600 text-white disabled:opacity-40">Capture Current Frame</button>
              <button type="button" onClick={onDownloadFrame} disabled={!frameUrl}
                className="p-2 rounded-lg bg-emerald-600 text-white disabled:opacity-40">Download PNG</button>
            </div>
            <p className="text-xs text-zinc-500">Uses the first source frame at or after the requested time, within one frame period for constant frame rate sources. At EOF the last decoded frame is used. Variable frame rate gaps or audio-only tails may differ.</p>
            {frameUrl && <figure>
              {/* Local object URL only; Next image optimization would send media to a server. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={frameUrl} alt={`Extracted original-source frame at ${frameTimeSeconds?.toFixed(3)} seconds`} className="max-h-[440px] max-w-full rounded-xl" />
              <figcaption className="text-sm text-zinc-600">Requested original-source time: {frameTimeSeconds?.toFixed(3)}s. Original resolution PNG.</figcaption>
            </figure>}
          </details>


        </section>}
        <div className="grid gap-3 sm:grid-cols-2">
          <details className="rounded-xl border border-zinc-200 p-4 text-sm text-zinc-600">
            <summary className="cursor-pointer font-semibold text-zinc-900">About formats and privacy</summary>
            <p className="mt-3">Desktop Chrome recommended. Files stay on your device. MP4 or MOV up to 100 MB and 5 minutes. PNG is available when your browser can play the source.</p>
            <p className="mt-2">Cut: H.264/AAC or MOV with 16-bit PCM, up to 1080p/30 fps. Compatible MOV can mute without cutting up to 4096 × 2160 or portrait equivalent, 60 fps. Mute without trimming keeps the original picture and re-encodes edited audio as AAC. Dolby Vision and PQ are not qualified for mute.</p>
          </details>
          {!remoteAvailable && <details className="rounded-xl border border-zinc-200 p-4 text-sm text-zinc-600">
            <summary className="cursor-pointer font-semibold text-zinc-900">Use with ChatGPT · optional</summary>
            <p className="mt-2">Open the separate connected editor and select the file again. Your media stays local. Agent muting requires a connected editor with the mute tool.</p>
            <a href="https://video-scissors-mcp-d.innosage-draft.workers.dev/tools/video-scissors"
              target="_blank" rel="noopener noreferrer" className="mt-2 inline-block rounded-lg border border-zinc-300 px-3 py-2 font-semibold text-zinc-900">Open ChatGPT-enabled editor</a>
          </details>}
        </div>
      </div>
    </ToolsLayout>
  );
}
