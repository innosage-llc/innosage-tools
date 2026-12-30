# Video Scissors local processing

Video Scissors inspects and processes a user-selected MP4 or MOV entirely in the
browser. The source is never modified. Mute-only accepts eligible single-track QuickTime H.264 or HVC1 Main (8-bit) / Main 10 HLG (BT.2020 plus BT.2020 non-constant matrix, AAC) within 100 MB, 300 seconds, 4096 × 2160 pixels or portrait equivalent and 60 fps. This path copies original video packets and verifies retained codec, pixel format, declared color, dimensions, rotation and browser playback before completion; no cuts, title cards or agent edits in this mode. Dolby Vision, PQ, and other unqualified HDR profiles remain preview/PNG-only when browser-playable. The local Source details disclosure explains eligibility and source characteristics without exposing media or storing the report. Supported edits use H.264 video with AAC audio, or QuickTime MOV with 16-bit PCM audio (signed little/big endian); exports remain MP4. Preview/PNG can fall back to the browser decoder for HEVC and other browser-playable MP4/MOV sources, but format alone does not unlock cut or mute. Clip intervals remain relative to the
original source and are concatenated in the listed order. Cuts re-encode H.264/AAC.
Audio-only edits copy the primary video packets and encode modified audio as
AAC, which is lossy. The page does not send media to an
API, account, storage service, analytics endpoint, or third-party CDN. The only
runtime fetches are same-origin requests for the local FFmpeg JavaScript and
compressed WebAssembly assets.

PNG frame capture is also browser-local and independent of MP4 editing history.
See [frame export, timing and MCP-D qualification](video-scissors-frames.md).

## Muting audio

- Choose MP4 or MOV. **Video** and **Audio** are two tracks for the same source,
  with one original-time playhead. Select a track or a region to edit it.
  Split the selected video clip at the playhead or set its start/end (the clips
  are the parts kept in the export). **Keep full video** clears trims.
- **Mute track** silences the whole source; choose **Mute ranges** for only part.
  Select a mute region, split it at the playhead, or drag the active region’s edges.
  Focus an edge then press Arrow Left/Right for a 0.1-second change (Shift: 1 second),
  or set start/end with **Use playhead** or exact seconds. Orange maps scheduled silence, not a waveform
  or rendered sound. Touch and keyboard users can use the original timeline,
  labeled buttons and numeric time inputs.
- Choose **Apply mute** (or **Cut & mute** when trimming), play the edited
  preview, then **Download MP4**. Switch Original/Edited to compare. Scrubbing
  the original timeline always takes you to original-source time. Unapplied
  changes block download. **Reset mute** and re-render to restore source audio;
  **Undo** returns to the previous completed mask, clip plan and exact output.
- If mute is unavailable, the audio panel shows the specific reason. Source
  details show reported local format facts. PNG and ChatGPT are optional and use
  their separate existing paths.
- Browser workflow check: after `npm run build`, run
  `node scripts/video-scissors-ux.e2e.mjs` (Mac, Chrome and FFmpeg).
  It tests keyboard import/seek, play/pause, start/end, remove/reset, 390px and
  1366px layouts, track selection/splitting, both mute outputs, original video packet hash and zero uploads.
  The workspace adapts visual track/zone and playhead patterns from
  [FrameCut](https://github.com/innosage-llc/framecut-web-editor),
  [Diffusion Studio](https://github.com/diffusionstudio/editor),
  [Kdenlive’s timeline](https://docs.kdenlive.org/en/user_interface/timeline.html) and
  [LosslessCut’s marking workflow](https://github.com/mifi/lossless-cut/blob/master/docs/getting-started.md).
  This editor still edits only the single selected source; it does not mix arbitrary tracks.
- Up to 20 source-second intervals, start inclusive and end exclusive, rounded
  to microseconds. Overlap and adjacency coalesce. The mask runs after audio
  timestamp alignment and before clipping; repeated clips inherit it. AAC
  encoding can soften edges; leave margin when removing sensitive words.
  The primary video and first AAC stream are used, not alternate tracks.
- With a matching MCP-D Worker only: check `tools/list` for `mute`, then
  `getproject` for generation, version and audioMode. Missing or pending mode
  means do not submit. Example arguments, replacing the version fields:
  `{"operationId":"mute-1","generation":1,"version":1,"ranges":[{"start":1.25,"end":3}]}`.
  Use `"ranges":"all"` for complete silence. Agent requests add to existing
  silence, never restore it implicitly. Check `status` until completed; the user
  previews and downloads locally. Audio mode is shared, not local mask values.
  Old tool catalogs and the ordinary static site do not provide agent control.
- For original MOV picker, edit-list delay, PCM-to-AAC and MP4 regressions, run `node scripts/video-scissors-mov.e2e.mjs` after `npm run build` on Mac with Chrome, `ffmpeg`, and `ffprobe`. It generates its own fixtures and leaves the source originals untouched.
- Reproduce the local agent flow: after build, run `npm --prefix workers/video-scissors-mcp run test:d:browser`.
  The synthetic local Worker/Chrome fixture checks consent, discovery, queue,
  control-only transport, FFmpeg.wasm renders, decoded PCM, unchanged video
  packet hashes (audio-only), undo, and revocation. This is not live deployment.

## Experimental #346 control boundary (local candidate only)

The separate Worker candidate can serve this same export and capability-enable
Gemini-authored connection/consent UI. Ordinary Pages has no such capability and
keeps local Cut/Mute/Undo usable. Only this opt-in candidate sends bounded same-origin
control/auth metadata; never filenames, media, blob URLs or output bytes. This is
not a zero-HTTP-body or zero-platform-telemetry claim. See
[the Worker contract](../../workers/video-scissors-mcp/README.md) for exact scopes,
30-minute project/token lifetimes, one-use proof, D1/KV revocation distinctions,
non-replay and known-result ACK recovery, background delivery and offline teardown.
Default config remains disabled. Local fixture PASS is not real ChatGPT, cloud
CPU/capacity qualification, production permission or Founder B acceptance.

## Limits and validation

All sources must be at most 100,000,000 bytes and no longer than 300 seconds.
Browser-playable MP4s within 4096 × 4096 may be used for **Frame-only** PNG
extraction; see the frame export runbook above. They never qualify for Cut on
browser metadata alone.

For MP4 Cut or Mute, sources must contain H.264 video and AAC audio. Video must have at most 1,920 × 1,080 pixels
and 30 frames per second. Each cut plan contains 1–20 ordered clips, every range is
finite, positive, and within the original duration, and the combined output is
at most 300 seconds. Metadata is read from FFmpeg's input log; the file suffix
and browser MIME type are not treated as proof of its container or codecs.

Explicit `(attached pic)` input stream entries are cover art and are excluded
from video codec/size/fps validation. Every remaining real video stream must
still be H.264 and every audio stream AAC; unsupported primary or secondary real
codecs are rejected for Cut. Metadata uses the first real video and first audio. Both
inspection and rendering select those streams explicitly with `0:V:0` and
`0:a:0`; [FFmpeg's uppercase V selector](https://ffmpeg.org/ffmpeg.html#Stream-specifiers-1)
excludes attached pictures, thumbnails and cover art. A supported secondary
stream or picture cannot rescue an unsupported real primary.

The page retains the selected source and at most the current and immediately
previous generated outputs in memory. Undo has exactly one level: it applies
only to the latest completed edit and restores its previous plan and preview.
The first cut can be undone to the original; after two cuts, Undo restores the
first output and cannot step back again. Each completion replaces the Undo
snapshot and releases older output references. Accepted operation IDs remain
string-only tombstones for the controller's lifetime, even after cached results
expire, so an old ID cannot execute a second cut or Undo with a fresh version.
Cancellation terminates the FFmpeg worker, and canceled or failed work does not
replace the previous preview or plan. Temporary virtual files exist only in
the current worker's in-memory filesystem. Closing or reloading the tab loses
the editing session; downloads are explicit and are not removed by Undo.

Audio is normalized with `aresample=async=1:first_pts=0` before slicing, so a
stream that starts at 1.978 seconds retains that leading silence. `apad` before
`atrim=start=…:end=…` fills trailing gaps through each requested interval, then
the clipped audio timestamps reset to zero. Video trims on the same original
input timeline and subtracts the requested start from PTS rather than moving
its first retained frame to zero. FFmpeg's common input timestamp adjustment
is shared by both streams; their start offsets are not reset independently.
The focused native FFmpeg regression checks delayed onset, content position,
and exact padded audio duration for cuts starting at zero and one second.
The host browser/WASM delayed-audio fixture is still required before acceptance.

## Runtime assets

Run `npm run prepare:video-scissors` after dependency installation to copy the
locked `@ffmpeg/ffmpeg` ESM JavaScript files and `@ffmpeg/core` loader into the
ignored `public/video-scissors/ffmpeg/` directory. The script gzip-compresses
the core WASM to keep the deployed asset below the Cloudflare Pages per-file
limit. `npm run build` runs this preparation through `prebuild`. Local development
can run the prepare command once before starting Next.js.

The WASM is decompressed in the browser and passed to the FFmpeg worker through
a Blob URL. The worker and core loader are served from the same origin; no
external runtime URL is configured. This relies on the host serving `.wasm.gz`
as a static asset (the browser code decompresses it explicitly, so no special
Content-Encoding behavior is required).

## Checks

The milestone A reference fixture is a 60-second 640×360, 24 fps H.264/AAC
synthetic MP4. Cutting 10–25 then 40–50 seconds must yield a 25-second file,
with clip timing and audio/video duration differences within 0.15 seconds.
The reference desktop budget is 30 seconds for that cut after source inspection;
local Chrome 155 measured 3.642 seconds. This is a reference measurement, not a
latency guarantee for every machine or the maximum 100 MB / five-minute input.
Maximum size/duration rejection uses deterministic boundary tests; a full
maximum-size performance qualification is not part of this milestone.

The browser fixture also checks reversed clip order, delayed audio onset, Undo,
cancel then explicit retry, processor-load failure then reselection, source hash
preservation and same-origin requests without media uploads or application sockets.
It generates a paired MP4 with synthetic blue MJPEG attached cover art and
verifies that a two-second browser/WASM cut contains the primary red video and
440 Hz audio, then verifies Undo. Parser regressions cover picture-before-main
ordering and retain unsupported primary/secondary codec and missing-audio guards.
Run it against an already running dev/static server or the exact staging origin:

```sh
# Use an existing Playwright install; set these paths for your environment.
VIDEO_SCISSORS_PLAYWRIGHT_MODULE=<installed-playwright-module> \
VIDEO_SCISSORS_CHROME=<desktop-chrome-executable> \
node scripts/video-scissors.e2e.mjs https://<preview-origin>
```

For staging, set `VIDEO_SCISSORS_EXPECTED_REVISION` to the merged commit. The
fixture verifies `/tools/release.json`, records source/browser identity, and
keeps synthetic downloads and screenshots under ignored `.deploy/`. For local
development first run `npm run prepare:video-scissors`, then start Next.js using
an unoccupied loopback port. The local test default is port 3450.

Run the deterministic controller tests with `npm run test:video-scissors` and
the product TypeScript check with `npx tsc --noEmit`. Before release, the host
must also run the generated WASM against the supplied synthetic fixture in a
real browser, confirm clip content/order/duration/audio sync, validate the
same-origin runtime asset URLs and privacy boundary, and inspect a production
build. Node tests do not establish actual browser/WASM media correctness.

The production synthetic input can be generated with
`node scripts/video-scissors-fixture.mjs`. It uses local FFmpeg filters and
contains no recordings or external downloads.

## Third-party source and license references

- [ffmpeg.wasm source](https://github.com/ffmpegwasm/ffmpeg.wasm) and its
  [MIT license](https://github.com/ffmpegwasm/ffmpeg.wasm/blob/main/LICENSE).
- The installed `@ffmpeg/ffmpeg` wrapper and `@ffmpeg/core` package metadata
  identify those packages as MIT licensed. The core contains the FFmpeg
  WebAssembly build; consult the [FFmpeg license and legal guidance](https://ffmpeg.org/legal.html)
  for FFmpeg and codec build licensing. Do not infer that every codec or linked
  component is covered by the wrapper package's MIT license.
- Installed dependency versions are locked in `package-lock.json` and
  `pnpm-lock.yaml`; the asset preparation script copies the installed locked
  files and does not fetch code at build or runtime.
