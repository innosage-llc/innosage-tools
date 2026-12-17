import { normalizeMute, sourceAudioFilter, type AudioMute } from './video-scissors-audio.ts';
import { isCoverPresetId, TITLE_CARD_SECONDS, type CoverPresetId } from './video-scissors-covers.ts';

export const VIDEO_SCISSORS_LIMITS = {
  maxSourceBytes: 100_000_000,
  maxDurationSeconds: 300,
  maxPixels: 1920 * 1080,
  maxFramePixels: 4096 * 4096,
  maxFrameDimension: 4096,
  maxFramesPerSecond: 30,
  maxMuteFramesPerSecond: 60,
  maxMutePixels: 4096 * 2160,
  maxClips: 20,
  maxOutputSeconds: 300,
  rememberedOperations: 20,
} as const;

export interface VideoClip {
  start: number;
  end: number;
}

// The ruler always uses original source time; edited preview concatenates clips.
export function sourceTimeFromRendered(seconds: number, clips: VideoClip[], coverSeconds = 0): number {
  let remaining = Math.max(0, seconds - coverSeconds);
  if (!clips.length) return remaining;
  for (const clip of clips) {
    const length = clip.end - clip.start;
    if (remaining < length) return clip.start + remaining;
    remaining -= length;
  }
  return clips[clips.length - 1].end;
}

export function videoScissorsFilter(clips: VideoClip[], mute: AudioMute = []): string {
  const parts: string[] = [];
  const muted = mute === 'all' || mute.length > 0;
  // Mask source samples once. Repeated/reordered clips then inherit the
  // same silences without cutting video or shifting the source clock.
  if (muted) parts.push(`[0:a:0]${sourceAudioFilter(mute)},asplit=${clips.length}${clips.map((_, i) => `[m${i}]`).join('')}`);
  clips.forEach((clip, index) => {
    const start = clip.start.toFixed(6);
    const end = clip.end.toFixed(6);
    // Subtract the requested boundary, not the first video frame's PTS.
    parts.push(`[0:V:0]trim=start=${start}:end=${end},setpts=PTS-${start}/TB[v${index}]`);
    // Materialize the input audio origin and trailing silence before slicing.
    const audio = muted ? `[m${index}]` : `[0:a:0]${sourceAudioFilter([])},`;
    parts.push(`${audio}apad,atrim=start=${start}:end=${end},asetpts=PTS-STARTPTS[a${index}]`);
  });
  parts.push(`${clips.map((_, index) => `[v${index}][a${index}]`).join('')}concat=n=${clips.length}:v=1:a=1[outv][outa]`);
  return parts.join(';');
}

export function videoScissorsCoverFilter(clips: VideoClip[], width: number, height: number, mute: AudioMute = []): string {
  const footage = videoScissorsFilter(clips, mute).replace('[outv][outa]', '[footv][foota]');
  return [footage,
    `[1:v]trim=duration=${TITLE_CARD_SECONDS},setpts=PTS-STARTPTS,setsar=1,format=yuv420p[cardv]`,
    `anullsrc=r=48000:cl=stereo,atrim=duration=${TITLE_CARD_SECONDS},asetpts=PTS-STARTPTS[carda]`,
    `[footv]scale=${width}:${height},setsar=1,fps=30,format=yuv420p[video]`,
    '[foota]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[audio]',
    '[cardv][carda][video][audio]concat=n=2:v=1:a=1[outv][outa]',
  ].join(';');
}

export interface VideoMetadata {
  duration: number;
  width: number;
  height: number;
  framesPerSecond: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  container?: 'quicktime';
  details?: SourceMediaDetails;
}

export interface SourceMediaDetails {
  container: string | null;
  video: string | null;
  audio: string | null;
  pixelFormat: string | null;
  bitDepth: number | null;
  color: string | null;
  colorSignature: string | null;
  codecTag: string | null;
  rotation: number | null;
  tracks: { video: number; audio: number } | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  duration: number | null;
}

export type SourceDiagnostics = SourceMediaDetails & { bytes: number; blocked: string | null };
const emptyDetails = (): SourceMediaDetails => ({
  container: null, video: null, audio: null, pixelFormat: null, bitDepth: null, color: null,
  colorSignature: null, codecTag: null, rotation: 0, tracks: null,
  width: null, height: null, fps: null, duration: null,
});

function parseClock(value: string): number | null {
  const match = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(value);
  if (!match) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

// Only media inspection/validation failures may use the native fallback.
// Processor loading or infrastructure failures keep their actionable error.
export class VideoInspectionError extends Error {
  readonly details?: SourceMediaDetails;
  constructor(message: string, details?: SourceMediaDetails) { super(message); this.details = details; }
}

const EDITABLE_MOV_PCM = /^(?:pcm_s16le|pcm_s16be)$/;
const EDITABLE_CODECS = 'Use H.264 video and AAC audio (or 16-bit PCM audio in MOV) to cut or mute.';
const HLG_COLOR_TUPLE = /(?:^|\/)bt2020nc\/bt2020\/arib-std-b67$/;

export function parseFfmpegMetadata(log: string, reportDetails = false): VideoMetadata {
  // The zero-frame inspection also reports its null output codecs. Only the
  // input section describes the selected media.
  log = log.split(/\n\s*(?:Stream mapping:|Output #)/, 1)[0];
  const inputLine = log.split('\n').find((line) => /^\s*Input #0,/.test(line));
  if (!inputLine || !/^\s*Input #0,\s*(?:mov,mp4|mp4|mov)(?:,|\s)/i.test(inputLine)) {
    throw new VideoInspectionError('The selected file is not a supported MP4 or MOV video or is corrupt.');
  }
  const durationMatch = /Duration:\s*(\d+:\d{2}:\d{2}(?:\.\d+)?)/.exec(log);
  // Match actual input stream headers, not metadata tags containing codec words.
  const streamLines = log.split('\n').filter((line) => /^\s*Stream #0:\d+(?:\[[^\]]*\])?(?:\([^)]*\))?:\s+(?:Video|Audio):/.test(line));
  // Cover art is a video entry too. Keep the existing guards for every real
  // video/audio stream, then use the first real video and first audio as V:0/a:0.
  const videoLines = streamLines.filter((line) => /\bVideo:/.test(line) && !/\(attached pic\)/i.test(line));
  const audioLines = streamLines.filter((line) => /\bAudio:/.test(line));
  const videoLine = videoLines[0];
  const audioLine = audioLines[0];
  // FFmpeg reports one demuxer for MP4 and MOV. Only allow PCM editing when
  // the input format metadata reports the QuickTime brand, not from a filename
  // or a stream tag. Keep the MP4 codec and multi-track guards unchanged.
  const formatMetadata = log.split(/\n\s*Stream #0:/, 1)[0];
  const quicktime = /^\s*major_brand\s*:\s*qt\s*$/im.test(formatMetadata);
  const readAudioCodec = (line: string) => /\bAudio:\s*(\w+)/i.exec(line)?.[1].toLowerCase();
  const audioCodec = audioLine && readAudioCodec(audioLine);
  const videoCodec = videoLine && /\bVideo:\s*(\w+)/i.exec(videoLine)?.[1].toLowerCase();
  const dimensions = videoLine && /(?:^|\s)(\d{2,5})x(\d{2,5})(?:\s|,|$)/.exec(videoLine);
  const frameRate = videoLine && /(?:^|\s)(\d+(?:\.\d+)?)\s+fps\b/.exec(videoLine);
  const duration = durationMatch ? parseClock(durationMatch[1]) : null;
  const pixelFormat = videoLine && /,\s*((?:yuva?|yuvj|gbr|rgb|bgr|nv|p0)[a-z0-9]{2,16})(?:\(|,|\s)/i.exec(videoLine)?.[1];
  const declaredBits = pixelFormat && /p(9|10|12|14|16)(?:le|be)$/i.exec(pixelFormat)?.[1];
  const dolby = /dovi|dolby vision/i.test(log);
  const hlg = /arib-std-b67/i.test(videoLine ?? '');
  const pq = /smpte2084/i.test(videoLine ?? '');
  const linesForVideo = videoLine ?? '';
  const codecTag = /\(([a-z0-9]{4})\s*\/\s*0x[a-f0-9]+\)/i.exec(linesForVideo)?.[1].toLowerCase() ?? null;
  const videoPixelAttrs = /,\s*[a-z0-9]{3,20}\(([^()]{0,80})\),\s*\d{2,5}x\d{2,5}\b/i.exec(linesForVideo)?.[1];
  const colorSignature = videoPixelAttrs?.split(/[,/]/).map(tag => tag.trim().toLowerCase())
    .filter(tag => /^(?:tv|pc|bt709|bt2020|bt2020nc|bt2020c|smpte170m|smpte2084|arib-std-b67)$/.test(tag)).join('/') || null;
  const angle = /display\s*matrix:\s+rotation of (-?\d+(?:\.\d+)?) degrees/i.exec(log)?.[1];
  const rotation = angle !== undefined ? Number(angle) : /display\s*matrix:/i.test(log) ? null : 0;
  const details: SourceMediaDetails = {
    container: quicktime ? 'QuickTime MOV' : 'MP4-family',
    video: videoCodec ?? null, audio: audioCodec ?? 'No audio track',
    pixelFormat: pixelFormat || null, bitDepth: declaredBits ? Number(declaredBits) : /^(?:yuvj?\d{3}p|yuva\d{3}p|nv12|nv21)$/i.test(pixelFormat || '') ? 8 : null,
    color: dolby ? 'Dolby Vision' : hlg ? 'HLG' : pq ? 'PQ' : /bt2020/i.test(videoLine ?? '') ? 'BT.2020' : /bt709/i.test(videoLine ?? '') ? 'BT.709' : null,
    colorSignature, codecTag, rotation, tracks: { video: videoLines.length, audio: audioLines.length },
    width: dimensions ? Number(dimensions[1]) : null, height: dimensions ? Number(dimensions[2]) : null,
    fps: frameRate ? Number(frameRate[1]) : null, duration,
  };
  // Only bounded, browser-playable profiles tested with packet-copy. Never
  // relabel hev1, transcode HDR, or silently drop an alternate audio stream.
  const hevcSingle = quicktime && codecTag === 'hvc1' && videoLines.length === 1 && audioLines.length === 1 && audioCodec === 'aac';
  const dynamicOrUnverifiedHdr = /dovi|dolby vision|smpte2084|hdr10|mastering display|content light/i.test(log);
  const hevcMain = /Video:\s*hevc\s*\(Main\)/i.test(linesForVideo) &&
    pixelFormat === 'yuv420p' && !hlg && !/bt2020/i.test(linesForVideo);
  const hevcHlg = /Video:\s*hevc\s*\(Main 10\)/i.test(linesForVideo) && pixelFormat === 'yuv420p10le' &&
    details.color === 'HLG' && HLG_COLOR_TUPLE.test(details.colorSignature ?? '');
  const hevc = hevcSingle && !dynamicOrUnverifiedHdr && (hevcMain || hevcHlg);
  if (!videoLine || (!hevc && videoLines.some((line) => !/Video:\s*h264\b/i.test(line))) || !audioCodec ||
    audioLines.some(line => {
      const codec = readAudioCodec(line);
      return codec !== 'aac' && !(quicktime && codec && EDITABLE_MOV_PCM.test(codec));
    })) {
    const reason = !audioCodec ? 'No audio track to mute.'
      : videoCodec === 'hevc' ? (!quicktime ? 'HEVC muting currently requires QuickTime MOV.'
        : videoLines.length !== 1 || audioLines.length !== 1 ? 'HEVC muting requires one video track and one audio track.'
        : audioCodec !== 'aac' ? 'HEVC muting requires an AAC audio track.'
        : dolby ? 'Dolby Vision MOV has no verified mute-only export path.'
        : !/\(hvc1\s*\//i.test(videoLine ?? '') ? 'HEVC muting requires an HVC1-encoded MOV.'
        : 'This HEVC video profile or color format is not qualified for mute-only export.')
      : EDITABLE_CODECS;
    throw new VideoInspectionError(`The selected file is not a supported MP4 or MOV for editing. ${reason}`, details);
  }
  if (!duration || !dimensions || !frameRate) {
    throw new VideoInspectionError('Could not verify source duration, resolution or frame rate for editing.', details);
  }
  return {
    duration,
    width: Number(dimensions[1]),
    height: Number(dimensions[2]),
    framesPerSecond: Number(frameRate[1]),
    videoCodec: hevc ? 'hevc' : 'h264',
    audioCodec,
    ...(reportDetails ? { details } : {}),
    ...(quicktime ? { container: 'quicktime' as const } : {}),
  };
}

export function verifyCopiedVideoDetails(source: SourceMediaDetails, output: SourceMediaDetails): void {
  const fields = ['video', 'codecTag', 'pixelFormat', 'bitDepth', 'color', 'colorSignature', 'rotation', 'width', 'height', 'fps'] as const;
  const hlg = source.color === 'HLG' || output.color === 'HLG';
  if ((hlg && (!HLG_COLOR_TUPLE.test(source.colorSignature ?? '') || !HLG_COLOR_TUPLE.test(output.colorSignature ?? ''))) ||
    source.rotation === null || output.rotation === null ||
    fields.some(key => source[key] !== output[key]) || output.audio !== 'aac' || output.tracks?.video !== 1 || output.tracks.audio !== 1 ||
    !source.duration || !output.duration || Math.abs(source.duration - output.duration) > .1) {
    throw new Error('The video metadata changed during audio-only export. The previous preview was kept.');
  }
}

export const MUTE_ONLY_MESSAGE = 'This MOV supports local audio muting, not cutting or title cards. MP4 export copies the original video without re-encoding.';
export const FRAME_ONLY_MESSAGE = 'Frame-only: PNG extraction works locally. To cut, use H.264 video with AAC (or 16-bit PCM in MOV), ≤1080p and ≤30 fps.';

export interface VideoScissorsSnapshot {
  frameOnly: boolean;
  diagnostics: SourceDiagnostics | null;
  canCut: boolean;
  canMute: boolean;
  frameUrl: string | null;
  frameTimeSeconds: number | null;
  sourceGeneration: number;
  version: number;
  fileName: string | null;
  duration: number;
  originalUrl: string | null;
  previewUrl: string | null;
  segments: VideoClip[];
  mute: AudioMute;
  audioPending: boolean;
  videoPending: boolean;
  renderedSegments: VideoClip[];
  renderedCoverSeconds: number;
  busy: boolean;
  progress: number;
  status: string;
  error: string | null;
  canUndo: boolean;
  hasOutput: boolean;
  coverPresetId: CoverPresetId | null;
}

export interface VideoScissorsCommand {
  operationId: string;
  sourceGeneration: number;
  version: number;
}

export type BrowserVideoMetadata = Pick<VideoMetadata, 'duration' | 'width' | 'height'>;

export interface VideoScissorsRenderer {
  inspectBrowser?(file: File, signal: AbortSignal): Promise<BrowserVideoMetadata>;
  extractBrowserFrame?(file: File, timeSeconds: number, signal: AbortSignal): Promise<Blob>;
  extractFrame?(file: File, timeSeconds: number, metadata: VideoMetadata, signal: AbortSignal): Promise<Blob>;
  inspect(file: File, signal: AbortSignal): Promise<VideoMetadata>;
  render(
    file: File,
    clips: VideoClip[],
    signal: AbortSignal,
    onProgress: (progress: number) => void,
    cover?: { presetId: CoverPresetId; metadata: VideoMetadata },
    mute?: AudioMute,
    metadata?: VideoMetadata,
  ): Promise<Blob>;
}

export interface VideoScissorsControllerOptions {
  renderer: VideoScissorsRenderer;
  createObjectURL?: (blob: Blob) => string;
  revokeObjectURL?: (url: string) => void;
}

export function validateSourceSize(bytes: number): void {
  if (!Number.isFinite(bytes) || bytes < 0) throw new Error('The selected file has an invalid size.');
  if (bytes > VIDEO_SCISSORS_LIMITS.maxSourceBytes) {
    throw new Error('Choose an MP4 or MOV file no larger than 100,000,000 bytes.');
  }
}

export function needsMuteOnly(metadata: VideoMetadata): boolean {
  return metadata.videoCodec === 'hevc' || (metadata.container === 'quicktime' && metadata.videoCodec === 'h264' &&
    (metadata.width * metadata.height > VIDEO_SCISSORS_LIMITS.maxPixels || (metadata.framesPerSecond ?? 0) > VIDEO_SCISSORS_LIMITS.maxFramesPerSecond));
}

export function validateMetadata(metadata: VideoMetadata): void {
  if (!Number.isFinite(metadata.duration) || metadata.duration <= 0) {
    throw new Error('The video duration could not be read. Check that the file is not corrupt.');
  }
  if (metadata.duration > VIDEO_SCISSORS_LIMITS.maxDurationSeconds) {
    throw new Error('Choose an MP4 or MOV video no longer than 300 seconds.');
  }
  if (!Number.isInteger(metadata.width) || !Number.isInteger(metadata.height) || metadata.width <= 0 || metadata.height <= 0) {
    throw new Error('The video dimensions could not be read. Check that the file is not corrupt.');
  }
  const muteOnly = needsMuteOnly(metadata);
  const maxPixels = muteOnly ? VIDEO_SCISSORS_LIMITS.maxMutePixels : VIDEO_SCISSORS_LIMITS.maxPixels;
  if (metadata.width * metadata.height > maxPixels ||
    (muteOnly && (Math.max(metadata.width, metadata.height) > VIDEO_SCISSORS_LIMITS.maxFrameDimension || Math.min(metadata.width, metadata.height) > 2160))) {
    throw new Error(muteOnly ? 'Mute-only exceeds 4096 × 2160 pixels (or portrait equivalent).' : 'Choose a video with no more than 1080p pixels.');
  }
  if (muteOnly && metadata.details?.tracks && (metadata.details.tracks.video !== 1 || metadata.details.tracks.audio !== 1)) throw new Error('Mute-only export needs exactly one video track and one audio track.');
  if (muteOnly && metadata.videoCodec === 'h264' && metadata.details &&
    (metadata.details.bitDepth !== 8 || ['Dolby Vision', 'HLG', 'PQ', 'BT.2020'].includes(metadata.details.color ?? ''))) {
    throw new Error('This H.264 MOV bit depth or color profile is not qualified for mute-only export.');
  }
  const fpsLimit = muteOnly ? VIDEO_SCISSORS_LIMITS.maxMuteFramesPerSecond : VIDEO_SCISSORS_LIMITS.maxFramesPerSecond;
  if (metadata.framesPerSecond === null || !Number.isFinite(metadata.framesPerSecond) || metadata.framesPerSecond <= 0 || metadata.framesPerSecond > fpsLimit) {
    throw new Error(`Choose a video recorded at no more than ${fpsLimit} frames per second.`);
  }
  const editableAudio = metadata.audioCodec === 'aac' ||
    (metadata.container === 'quicktime' && metadata.audioCodec && EDITABLE_MOV_PCM.test(metadata.audioCodec));
  const eligibleHevcAudioOnly = metadata.videoCodec === 'hevc' && metadata.container === 'quicktime' && metadata.audioCodec === 'aac';
  if ((!eligibleHevcAudioOnly && metadata.videoCodec !== 'h264') || !editableAudio) throw new Error(EDITABLE_CODECS);
}

export function validateBrowserMetadata(metadata: BrowserVideoMetadata): void {
  if (!Number.isFinite(metadata.duration) || metadata.duration <= 0 || metadata.duration > VIDEO_SCISSORS_LIMITS.maxDurationSeconds) {
    throw new Error('Choose a browser-playable MP4 or MOV with a finite duration of up to 300 seconds.');
  }
  if (!Number.isInteger(metadata.width) || !Number.isInteger(metadata.height) || metadata.width <= 0 || metadata.height <= 0 ||
    metadata.width > VIDEO_SCISSORS_LIMITS.maxFrameDimension || metadata.height > VIDEO_SCISSORS_LIMITS.maxFrameDimension ||
    metadata.width * metadata.height > VIDEO_SCISSORS_LIMITS.maxFramePixels) {
    throw new Error('PNG extraction requires video dimensions within 4096 × 4096 pixels.');
  }
}

export function validateVideoClips(clips: VideoClip[], duration: number): void {
  if (clips.length === 0) throw new Error('Add at least one clip before cutting the video.');
  if (clips.length > VIDEO_SCISSORS_LIMITS.maxClips) {
    throw new Error('A cut can contain no more than 20 clips.');
  }
  let total = 0;
  for (const clip of clips) {
    if (!Number.isFinite(clip.start) || !Number.isFinite(clip.end)) {
      throw new Error('Clip times must be finite numbers.');
    }
    if (clip.start < 0 || clip.end > duration) {
      throw new Error('Each clip must stay within the original video duration.');
    }
    if (clip.end <= clip.start) throw new Error('Each clip end must be later than its start.');
    total += clip.end - clip.start;
  }
  if (total > VIDEO_SCISSORS_LIMITS.maxOutputSeconds) {
    throw new Error('The combined output cannot be longer than 300 seconds.');
  }
}

interface StableView {
  mute: AudioMute;
  segments: VideoClip[];
  previewUrl: string | null;
  outputBlob: Blob | null;
  coverPresetId: CoverPresetId | null;
}

interface ActiveOperation {
  id: string;
  kind: 'inspect' | 'cut' | 'extractframe';
  sourceGeneration: number;
  abort: AbortController;
}

export type OperationStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'stale';

export class VideoScissorsController {
  private readonly renderer: VideoScissorsRenderer;
  private readonly makeUrl: (blob: Blob) => string;
  private readonly revokeUrl: (url: string) => void;
  private readonly listeners = new Set<() => void>();
  private readonly commandResults = new Map<string, Promise<unknown>>();
  // Session-lifetime tombstones contain IDs only, never media or result closures.
  private readonly acceptedIds = new Set<string>();
  private readonly operationStatuses = new Map<string, OperationStatus>();
  private completed: StableView | null = null;
  private snapshot: VideoScissorsSnapshot = {
    frameOnly: false,
    diagnostics: null,
    canCut: false,
    canMute: false,
    frameUrl: null,
    frameTimeSeconds: null,
    sourceGeneration: 0,
    version: 0,
    fileName: null,
    duration: 0,
    originalUrl: null,
    previewUrl: null,
    segments: [],
    mute: [],
    audioPending: false,
    videoPending: false,
    renderedSegments: [],
    renderedCoverSeconds: 0,
    busy: false,
    progress: 0,
    status: '',
    error: null,
    canUndo: false,
    hasOutput: false,
    coverPresetId: null,
  };
  private source: File | null = null;
  private metadata: VideoMetadata | null = null;
  private active: ActiveOperation | null = null;
  private outputBlob: Blob | null = null;
  private frameBlob: Blob | null = null;
  private latestMute: AudioMute = [];
  private latestCompletedPlan: VideoClip[] = [];
  private disposed = false;

  constructor(options: VideoScissorsControllerOptions) {
    this.renderer = options.renderer;
    this.makeUrl = options.createObjectURL ?? ((blob) => URL.createObjectURL(blob));
    this.revokeUrl = options.revokeObjectURL ?? ((url) => URL.revokeObjectURL(url));
  }

  getSnapshot = (): VideoScissorsSnapshot => this.snapshot;

  getOperationStatus(operationId: string): OperationStatus | undefined {
    return this.operationStatuses.get(operationId);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  selectSource(file: File, operationId = this.newOperationId('source')): Promise<void> {
    const existing = this.commandResults.get(operationId) as Promise<void> | undefined;
    if (existing) return existing;
    if (this.disposed || this.acceptedIds.has(operationId)) return Promise.resolve();
    this.acceptedIds.add(operationId);
    const generation = this.snapshot.sourceGeneration + 1;
    this.invalidateActive();
    this.clearOutputHistory();
    if (this.snapshot.frameUrl) this.revokeUrl(this.snapshot.frameUrl);
    this.frameBlob = null;
    if (this.snapshot.originalUrl) this.revokeUrl(this.snapshot.originalUrl);
    this.source = null;
    this.metadata = null;
    this.outputBlob = null;
    this.latestCompletedPlan = [];
    this.latestMute = [];
    this.snapshot = {
      frameOnly: false,
      diagnostics: null,
      canCut: false,
      canMute: false,
      frameUrl: null,
      frameTimeSeconds: null,
      sourceGeneration: generation,
      version: this.snapshot.version + 1,
      fileName: file.name,
      duration: 0,
      originalUrl: this.makeUrl(file),
      previewUrl: null,
      segments: [],
      mute: [],
      audioPending: false,
      videoPending: false,
      renderedSegments: [],
      renderedCoverSeconds: 0,
      busy: true,
      progress: 0,
      status: 'Checking local video…',
      error: null,
      canUndo: false,
      hasOutput: false,
      coverPresetId: null,
    };
    this.publish();
    const abort = new AbortController();
    this.active = { id: operationId, kind: 'inspect', sourceGeneration: generation, abort };
    this.operationStatuses.set(operationId, 'running');
    const task = this.inspectSource(file, operationId, generation, abort);
    this.rememberCommand(operationId, task);
    return task;
  }

  setSegments(segments: VideoClip[], sourceGeneration = this.snapshot.sourceGeneration): boolean {
    if (this.disposed || this.snapshot.busy || !this.snapshot.canCut || !this.source || sourceGeneration !== this.snapshot.sourceGeneration) return false;
    // Keep temporary editor values visible; the Cut operation validates the complete plan.
    const videoPending = segments.length !== this.latestCompletedPlan.length ||
      segments.some((clip, index) => clip.start !== this.latestCompletedPlan[index].start || clip.end !== this.latestCompletedPlan[index].end);
    this.snapshot = { ...this.snapshot, version: this.snapshot.version + 1, segments: segments.map((clip) => ({ ...clip })), videoPending, error: null, status: '' };
    this.publish();
    return true;
  }

  setMute(mute: AudioMute, sourceGeneration = this.snapshot.sourceGeneration): boolean {
    if (this.disposed || this.snapshot.busy || !this.snapshot.canMute || sourceGeneration !== this.snapshot.sourceGeneration) return false;
    const audioPending = JSON.stringify(mute) !== JSON.stringify(this.latestMute);
    this.snapshot = { ...this.snapshot, version: this.snapshot.version + 1, mute, audioPending, error: null, status: '' };
    this.publish();
    return true;
  }

  // Remote edits can add silence, not accidentally restore a previously
  // muted word. Only a completed render commits the new mask.
  mute(command: VideoScissorsCommand, ranges: AudioMute, canComplete: () => boolean): Promise<void> {
    const current = this.snapshot.mute;
    const plan = current === 'all' || ranges === 'all' ? 'all' : [...current, ...ranges];
    return this.renderPlan(command, this.snapshot.segments, this.snapshot.coverPresetId, plan, canComplete);
  }

  cut(command: VideoScissorsCommand): Promise<void> {
    return this.renderPlan(command, this.snapshot.segments, this.snapshot.coverPresetId);
  }

  extractFrame(command: VideoScissorsCommand, timeSeconds: number, canComplete = () => true): Promise<void> {
    const existing = this.commandResults.get(command.operationId) as Promise<void> | undefined;
    if (existing) return existing;
    if (this.acceptedIds.has(command.operationId) || !this.isCurrent(command) || !this.source || !this.metadata || this.snapshot.busy) return Promise.resolve();
    if (!Number.isFinite(timeSeconds) || timeSeconds < 0 || timeSeconds >= this.snapshot.duration) {
      this.setError('Frame time must be within the original video, before its end.');
      return Promise.resolve();
    }
    const source = this.source, metadata = this.metadata;
    const nativeFrames = !this.snapshot.canCut;
    const abort = new AbortController(), generation = this.snapshot.sourceGeneration;
    this.acceptedIds.add(command.operationId);
    this.active = { id: command.operationId, kind: 'extractframe', sourceGeneration: generation, abort };
    this.operationStatuses.set(command.operationId, 'running');
    this.snapshot = { ...this.snapshot, version: this.snapshot.version + 1, busy: true, progress: 0, error: null, status: 'Extracting original-source PNG locally…' };
    this.publish();
    const task = (async () => {
      try {
        const blob = nativeFrames
          ? await this.renderer.extractBrowserFrame!(source, timeSeconds, abort.signal)
          : await this.renderer.extractFrame!(source, timeSeconds, metadata, abort.signal);
        if (!this.isActive(command.operationId, generation) || abort.signal.aborted) return;
        // Recheck a remote lease at commit time: background timers may be delayed.
        if (!canComplete()) { this.cancel(); return; }
        if (!blob.size || blob.type !== 'image/png') throw new Error('Empty PNG');
        const url = this.makeUrl(blob);
        if (this.snapshot.frameUrl) this.revokeUrl(this.snapshot.frameUrl);
        this.frameBlob = blob;
        this.operationStatuses.set(command.operationId, 'completed');
        this.snapshot = { ...this.snapshot, frameUrl: url, frameTimeSeconds: timeSeconds, status: 'Frame complete. Download PNG below.', error: null, progress: 100 };
      } catch (error) {
        if (!this.isActive(command.operationId, generation)) return;
        this.operationStatuses.set(command.operationId, abort.signal.aborted ? 'cancelled' : 'failed');
        this.snapshot = { ...this.snapshot, error: nativeFrames ? `${this.message(error, 'Browser frame extraction failed.')} Your previous PNG was kept.` : 'Frame extraction failed. Your previous PNG was kept.', status: '', progress: 0 };
      } finally {
        if (this.isActive(command.operationId, generation)) {
          this.active = null;
          this.snapshot = { ...this.snapshot, busy: false, version: this.snapshot.version + 1 };
          this.publish();
        }
      }
    })();
    this.rememberCommand(command.operationId, task);
    return task;
  }

  createFrameDownload(): { blob: Blob; fileName: string } | null {
    if (!this.frameBlob) return null;
    return { blob: this.frameBlob, fileName: `frame-${this.snapshot.frameTimeSeconds?.toFixed(3)}.png` };
  }

  applyCoverPreset(command: VideoScissorsCommand, presetId: unknown): Promise<void> {
    if (!isCoverPresetId(presetId)) return Promise.resolve();
    // Always render from the original source, never prepend to a rendered output.
    const clips = this.snapshot.segments.length ? this.snapshot.segments : [{ start: 0, end: this.snapshot.duration }];
    return this.renderPlan(command, clips, presetId);
  }

  private renderPlan(command: VideoScissorsCommand, plan: VideoClip[], presetId: CoverPresetId | null,
    mute = this.snapshot.mute, canComplete = () => true): Promise<void> {
    const existing = this.commandResults.get(command.operationId) as Promise<void> | undefined;
    if (existing) return existing;
    if (this.acceptedIds.has(command.operationId)) return Promise.resolve();
    if (!this.isCurrent(command) || !this.source || !this.metadata || this.snapshot.busy) return Promise.resolve();
    if (!this.validateCutPlan(plan, presetId, mute)) return Promise.resolve();
    const normalized = normalizeMute(mute, this.snapshot.duration);
    const source = this.source;
    this.acceptedIds.add(command.operationId);
    const generation = this.snapshot.sourceGeneration;
    const clips = plan.map((clip) => ({ ...clip }));
    const before: StableView = { mute: this.latestMute, segments: this.latestCompletedPlan.map((clip) => ({ ...clip })), previewUrl: this.snapshot.previewUrl, outputBlob: this.outputBlob, coverPresetId: this.snapshot.coverPresetId };
    const abort = new AbortController();
    this.active = { id: command.operationId, kind: 'cut', sourceGeneration: generation, abort };
    this.operationStatuses.set(command.operationId, 'running');
    this.snapshot = { ...this.snapshot, version: this.snapshot.version + 1, busy: true, progress: 0, status: 'Preparing local video…', error: null };
    this.publish();
    const task = this.renderCut(command.operationId, generation, source, clips, before, abort, presetId, normalized, canComplete);
    this.rememberCommand(command.operationId, task);
    return task;
  }

  validateCutPlan(clips: VideoClip[], presetId = this.snapshot.coverPresetId, mute = this.snapshot.mute): boolean {
    try {
      if (!this.snapshot.canMute) throw new Error(FRAME_ONLY_MESSAGE);
      const ranges = normalizeMute(mute, this.snapshot.duration);
      const audioOnly = !clips.length && !presetId && (ranges === 'all' || ranges.length || this.snapshot.audioPending || this.snapshot.videoPending);
      if (!audioOnly && !this.snapshot.canCut) throw new Error(MUTE_ONLY_MESSAGE);
      if (!audioOnly) validateVideoClips(clips.length || !presetId || !this.snapshot.videoPending ? clips : [{ start: 0, end: this.snapshot.duration }], this.snapshot.duration);
      if (clips.length && ranges !== 'all' && ranges.some(range =>
        !(this.latestMute !== 'all' && this.latestMute.some(old => old.start === range.start && old.end === range.end)) &&
        !clips.some(clip => clip.start < range.end && clip.end > range.start))) {
        throw new Error('Each mute range must overlap a clip you are keeping. Use original video seconds.');
      }
      if (presetId && (clips.length ? clips.reduce((total, clip) => total + clip.end - clip.start, TITLE_CARD_SECONDS) : this.snapshot.duration + TITLE_CARD_SECONDS) > VIDEO_SCISSORS_LIMITS.maxOutputSeconds) {
        throw new Error('The title card and clips together cannot exceed 300 seconds. Shorten the clip plan.');
      }
      return true;
    }
    catch (error) { this.setError(error instanceof Error ? error.message : 'The clip plan is invalid.'); return false; }
  }

  cancel(): void {
    if (!this.active) return;
    const active = this.active;
    active.abort.abort();
    this.active = null;
    this.operationStatuses.set(active.id, 'cancelled');
    this.snapshot = { ...this.snapshot, version: this.snapshot.version + 1, busy: false, progress: 0, status: 'Processing cancelled. Your previous preview and clip plan were kept.' };
    this.publish();
  }

  undo(command: VideoScissorsCommand): boolean {
    if (this.acceptedIds.has(command.operationId)) return false;
    if (!this.isCurrent(command) || this.snapshot.busy || !this.completed) return false;
    this.acceptedIds.add(command.operationId);
    const latest = this.completed;
    this.completed = null;
    if (this.snapshot.previewUrl && this.snapshot.previewUrl !== latest.previewUrl) this.revokeUrl(this.snapshot.previewUrl);
    this.outputBlob = latest.outputBlob;
    this.latestMute = latest.mute;
    this.latestCompletedPlan = latest.segments.map((clip) => ({ ...clip }));
    this.snapshot = {
      ...this.snapshot,
      version: this.snapshot.version + 1,
      segments: latest.segments.map((clip) => ({ ...clip })),
      mute: latest.mute,
      audioPending: false,
      videoPending: false,
      renderedSegments: this.latestCompletedPlan,
      renderedCoverSeconds: latest.coverPresetId ? TITLE_CARD_SECONDS : 0,
      previewUrl: latest.previewUrl,
      coverPresetId: latest.coverPresetId,
      canUndo: false,
      hasOutput: this.outputBlob !== null,
      status: 'Previous completed edit restored.',
      error: null,
    };
    this.rememberCommand(command.operationId, Promise.resolve(true));
    this.operationStatuses.set(command.operationId, 'completed');
    this.publish();
    return true;
  }

  createDownload(): { blob: Blob; fileName: string } | null {
    if (!this.outputBlob || !this.snapshot.hasOutput || this.snapshot.busy || this.snapshot.audioPending || this.snapshot.videoPending) return null;
    const baseName = (this.snapshot.fileName ?? 'video').replace(/\.(?:mp4|mov)$/i, '') || 'video';
    const suffix = this.latestMute === 'all' || this.latestMute.length ? 'muted' : 'cut';
    return { blob: this.outputBlob, fileName: `${baseName}-${suffix}.mp4` };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.invalidateActive();
    const urls = new Set<string>();
    if (this.snapshot.frameUrl) urls.add(this.snapshot.frameUrl);
    this.frameBlob = null;
    if (this.snapshot.originalUrl) urls.add(this.snapshot.originalUrl);
    if (this.snapshot.previewUrl) urls.add(this.snapshot.previewUrl);
    if (this.completed?.previewUrl) urls.add(this.completed.previewUrl);
    for (const url of urls) this.revokeUrl(url);
    this.completed = null;
    this.outputBlob = null;
    this.source = null;
    this.listeners.clear();
  }

  private async inspectSource(file: File, id: string, generation: number, abort: AbortController): Promise<void> {
    let record = emptyDetails();
    let blocked: string | null = null;
    const facts = () => ({ ...record, bytes: file.size, blocked });
    try {
      validateSourceSize(file.size);
      let metadata: VideoMetadata;
      let frameOnly = false;
      let muteOnly = false;
      let inspected = false;
      try {
        metadata = await this.renderer.inspect(file, abort.signal);
        inspected = true;
        record = metadata.details ?? { ...emptyDetails(), duration: metadata.duration, fps: metadata.framesPerSecond,
          width: metadata.width, height: metadata.height, video: metadata.videoCodec, audio: metadata.audioCodec,
          container: metadata.container === 'quicktime' ? 'QuickTime MOV' : 'MP4-family' };
        validateMetadata(metadata);
      } catch (error) {
        abort.signal.throwIfAborted();
        if (error instanceof VideoInspectionError && error.details) record = error.details;
        blocked = this.message(error, 'This input cannot be edited.');
        if ((!inspected && !(error instanceof VideoInspectionError)) || !this.renderer.inspectBrowser || !this.renderer.extractBrowserFrame) throw error;
        const native = await this.renderer.inspectBrowser(file, abort.signal);
        validateBrowserMetadata(native);
        record = { ...record, duration: record.duration ?? native.duration, width: record.width ?? native.width, height: record.height ?? native.height };
        // Browser APIs cannot establish codec or frame rate. Never infer Cut eligibility.
        metadata = { ...native, framesPerSecond: null, videoCodec: null, audioCodec: null };
        frameOnly = true;
      }
      if (!frameOnly && needsMuteOnly(metadata)) {
        if (!this.renderer.inspectBrowser || !this.renderer.extractBrowserFrame) throw new VideoInspectionError(EDITABLE_CODECS);
        const native = await this.renderer.inspectBrowser(file, abort.signal);
        validateBrowserMetadata(native);
        if (Math.abs(native.duration - metadata.duration) > .1) {
          metadata = { ...native, framesPerSecond: null, videoCodec: null, audioCodec: null };
          blocked = 'Container time and browser preview duration differ; mute ranges cannot be aligned safely.';
          frameOnly = true;
        } else {
          muteOnly = true;
        }
      }
      if (!this.isActive(id, generation) || abort.signal.aborted) {
        if (this.operationStatuses.get(id) === 'running') this.operationStatuses.set(id, 'stale');
        return;
      }
      this.source = file;
      this.metadata = metadata;
      this.active = null;
      this.operationStatuses.set(id, 'completed');
      this.snapshot = { ...this.snapshot, version: this.snapshot.version + 1, duration: metadata.duration, diagnostics: facts(), frameOnly, canCut: !frameOnly && !muteOnly, canMute: !frameOnly, busy: false, status: frameOnly ? FRAME_ONLY_MESSAGE : muteOnly ? MUTE_ONLY_MESSAGE : 'Video ready. Clip times use the original video.', error: null };
      this.publish();
    } catch (error) {
      if (!this.isActive(id, generation)) {
        if (this.operationStatuses.get(id) === 'running') this.operationStatuses.set(id, 'stale');
        return;
      }
      this.active = null;
      this.operationStatuses.set(id, abort.signal.aborted ? 'cancelled' : 'failed');
      this.snapshot = { ...this.snapshot, version: this.snapshot.version + 1, duration: 0, diagnostics: abort.signal.aborted ? null : { ...facts(), blocked: this.message(error, 'The selected file cannot be opened locally.') }, busy: false, status: '', error: abort.signal.aborted ? 'Video inspection was cancelled.' : this.message(error, 'The selected file is not a supported MP4 or MOV video.') };
      this.publish();
    }
  }

  private async renderCut(id: string, generation: number, source: File, clips: VideoClip[], before: StableView, abort: AbortController,
    presetId: CoverPresetId | null, mute: AudioMute, canComplete: () => boolean): Promise<void> {
    try {
      const output = await this.renderer.render(source, clips, abort.signal, (progress) => {
        if (!this.isActive(id, generation) || !Number.isFinite(progress)) return;
        this.snapshot = { ...this.snapshot, progress: Math.max(0, Math.min(99, Math.round(progress))) };
        this.publish();
      }, presetId ? { presetId, metadata: this.metadata! } : undefined, mute, this.metadata!);
      if (!this.isActive(id, generation) || abort.signal.aborted) {
        if (this.operationStatuses.get(id) === 'running') this.operationStatuses.set(id, 'stale');
        return;
      }
      if (!canComplete()) { this.cancel(); return; }
      if (!output.size) throw new Error('The video processor returned an empty output.');
      const url = this.makeUrl(output);
      if (this.snapshot.previewUrl && this.snapshot.previewUrl !== before.previewUrl) this.revokeUrl(this.snapshot.previewUrl);
      // Replace the single Undo snapshot on every completion, releasing older media.
      if (this.completed?.previewUrl && this.completed.previewUrl !== before.previewUrl) this.revokeUrl(this.completed.previewUrl);
      this.completed = before;
      this.outputBlob = output;
      this.latestMute = mute;
      this.latestCompletedPlan = clips.map((clip) => ({ ...clip }));
      this.active = null;
      this.operationStatuses.set(id, 'completed');
      const status = mute === 'all' ? 'All audio muted. Preview or download your MP4.'
        : mute.length ? 'Selected ranges muted. Preview or download your MP4.'
        : !clips.length ? before.segments.length ? 'Full video restored. Preview or download your MP4.' : 'Original audio restored.'
        : presetId ? 'Title card complete. Download your MP4 below.' : 'Cut complete. Your original video is unchanged.';
      this.snapshot = { ...this.snapshot, version: this.snapshot.version + 1, segments: clips, mute, audioPending: false,
        videoPending: false, renderedSegments: this.latestCompletedPlan, renderedCoverSeconds: presetId ? TITLE_CARD_SECONDS : 0,
        coverPresetId: presetId, previewUrl: url, hasOutput: true, busy: false, progress: 100, status, error: null, canUndo: true };
      this.publish();
    } catch (error) {
      if (!this.isActive(id, generation)) {
        if (this.operationStatuses.get(id) === 'running') this.operationStatuses.set(id, 'stale');
        return;
      }
      this.active = null;
      const cancelled = abort.signal.aborted;
      this.operationStatuses.set(id, cancelled ? 'cancelled' : 'failed');
      this.snapshot = { ...this.snapshot, version: this.snapshot.version + 1, busy: false, progress: 0, status: cancelled ? 'Processing cancelled. Your previous preview and clip plan were kept.' : '', error: cancelled ? null : 'Video processing failed. Your previous preview and clip plan were kept.' };
      this.publish();
    }
  }

  private isCurrent(command: VideoScissorsCommand): boolean {
    return !this.disposed && command.sourceGeneration === this.snapshot.sourceGeneration && command.version === this.snapshot.version;
  }

  private isActive(id: string, generation: number): boolean {
    return !this.disposed && this.active?.id === id && this.active.sourceGeneration === generation && this.snapshot.sourceGeneration === generation;
  }

  private invalidateActive(): void {
    if (!this.active) return;
    this.active.abort.abort();
    this.operationStatuses.set(this.active.id, 'stale');
    this.active = null;
  }

  private clearOutputHistory(): void {
    const urls = new Set<string>();
    if (this.snapshot.previewUrl) urls.add(this.snapshot.previewUrl);
    if (this.completed?.previewUrl) urls.add(this.completed.previewUrl);
    for (const url of urls) this.revokeUrl(url);
    this.completed = null;
  }

  private setError(message: string): void {
    this.snapshot = { ...this.snapshot, version: this.snapshot.version + 1, status: '', error: message };
    this.publish();
  }

  private message(error: unknown, fallback: string): string {
    return error instanceof Error && error.message && !error.message.includes('source.mp4') ? error.message : fallback;
  }

  private newOperationId(prefix: string): string {
    return `${prefix}-${this.snapshot.sourceGeneration + 1}-${this.snapshot.version + 1}`;
  }

  private rememberCommand(id: string, result: Promise<unknown>): void {
    this.commandResults.set(id, result);
    while (this.commandResults.size > VIDEO_SCISSORS_LIMITS.rememberedOperations * 2) {
      const oldest = this.commandResults.keys().next().value;
      if (oldest === undefined) break;
      this.commandResults.delete(oldest);
      this.operationStatuses.delete(oldest);
    }
  }

  private publish(): void {
    for (const listener of this.listeners) listener();
  }
}
