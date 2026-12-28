# Photo Restore Web: M0 feasibility (#176 under #175)

Experimental reference measurements only. This is not the MVP, a shipped route, or a quality or deployment approval. Use generated test patterns only. External model weights, the Windows application/source, raw runtime traces and potentially sensitive images are deliberately NOT checked in.

## Decision for founder review

**Technical feasibility: GO on the two tested desktop Chromium configurations. Product release: not approved.** The old Windows-reference blocker was resolved by running the installed V0.2 and headed Edge on the same physical Windows host. The main tradeoff is the 1080×1620 portrait: 16.4 s on M3 Ultra versus 52.8 s on GTX 1080, after model initialization. No M1 work or deployment is authorized. M0 remains open for founder visual and latency acceptance.

**View first:** [input / native / browser comparison](evidence/visual-comparison.png), then the 100%-pixel pairs for [Mac](evidence/100pct-macos.png) and [Windows](evidence/100pct-windows.png). The sources are generated; these are not customer photographs. All six fixtures retained orientation, framing, portrait-like landmark positions and visible test text. Natural/Clarity+ kept distinct finishing. Inspect letter edges and fine texture: browser output is observably **not** identical to native. Real identity/hair/old-print fidelity was not tested. Twelve native-versus-browser pairs per platform, all 192×128 (EXIF6 case 128×192). PSNR 29.13–37.82 dB / RGB mean absolute error 1.02–5.82 of 255 on Mac; 29.13–37.81 / 1.04–5.83 on Windows. See [Mac pair metrics](evidence/macos-quality.json) and [Windows pair metrics](evidence/windows-quality.csv).

| Measured locally (cold asset transfer excluded from image timings) | Mac Studio M3 Ultra, 60-core GPU, 96 GB, Chrome 159.0.8154.113 / Metal | i7-7700, GTX 1080, 15.5 GiB, headed Edge 159.0.4402.78 / D3D11 |
|---|---:|---:|
| Model fetch on loopback / total cold initialization / warm session recreation | 34 ms / 0.87 s / 0.45 s | 232 ms / 3.52 s / 1.63 s |
| 960×640 → 3840×2560, Clarity+, JPG97 (12 tiles): model inference / end-to-end | 4.95 s / **6.27 s** | 16.28 s / **20.31 s** |
| 1080×1620 → 2560×3840, Clarity+, JPG97 (35 tiles): model inference / end-to-end | 14.57 s / **16.40 s** | 46.77 s / **52.76 s** |
| Sampled browser-process-tree peak during portrait | 2.49 GiB summed RSS | 1.89 GiB summed working set (2.33 GiB with concurrent recovery) |
| Longest observed 20-ms UI heartbeat interval during portrait | 22.2 ms | 22.6 ms |
| Unexpected application requests | 0 | 0 |

Timing includes decode, local inference/readback, finishing, and encoded full-resolution export; not a filesystem-download or browser-launch benchmark. OS memory metrics are not exclusive/private memory and are not directly equivalent. Dedicated VRAM was not measured. Reports: [Mac smaller](evidence/benchmark.json), [Mac portrait](evidence/macos-portrait-benchmark.json), [decoded Mac portrait](evidence/macos-portrait-verify.json), [Windows smaller](evidence/windows-benchmark.json), [Windows portrait](evidence/windows-portrait-benchmark.json). Windows portrait export: 665,386 bytes, SHA-256 `ad7417ce8944f9fab2763d2d2335f79e44415051d1d833102feb1d84819dd328`. No flags substituted a software GPU; inference requires GPU buffers, and the worker disables CPU execution fallback. The ONNX Web runtime's WASM orchestration asset is not a WASM inference fallback.

**Provisional budgets for this spike**, not broad hardware promises or p95s: already-loaded 1.75MP→4K portrait ≤20 s on this Mac / ≤65 s on this GTX 1080; process-tree peak ≤3 GiB on each with its measured metric; UI heartbeat interval ≤50 ms. Cold first use at an emulated 25 Mbps/50 ms RTT: model alone 21.53 s for 67.05 MB. Model + runtime are about 96 MB before caching; target ≤40 s for asset transfer+initialization on a comparable link (estimate, not a measured public-CDN end-to-end time). See [shaped cold transfer](evidence/cold-download.json). Do not promise these budgets for integrated-only GPUs, smaller memory systems, mobile, larger inputs, or batches. Single 4K exports do not establish unlimited input or queued throughput.

**Privacy and failure behavior:** using the local file picker, all 9 Mac / 20 Windows application requests in the recorded representative suites were allowlisted static same-origin GETs; no upload bodies, query strings, filenames, telemetry or image-derived network payloads. Download of dependencies before testing is separate. Cold offline/unavailable model gives an actionable retry; reconnect succeeded on both platforms. In an already-loaded Mac tab both modes exported offline. A simulated missing WebGPU API failed with a compatible-browser message, without alternate inference. Neither offline reload/long-term cache nor whole-device traffic was certified. See [negative controls](evidence/negatives.json).

**Remaining gate:** founder to inspect side-by-sides and accept or reject the older Windows device's ~53 s wait. Do not redistribute/rehost the model until model-weight terms are verified; no bias/identity guarantee follows from geometric faces. Further device coverage or tests using explicitly consented/licensed realistic portraits would be separate work.

## Private reference

Validated the exact installed Windows V0.2 executable against its build output (SHA-256 `79f40bd5875aaa44d1f13169c2ee4a6e7eba7c2c8de88a457af11c456ff7309b`). Source fingerprints: Engine.cs `d6f0228d5387f3a709ac92f8f55263110f0521cb73d7a8b0319d20dce6fca32e`; Main.xaml `4c074ffc265ec8905bf992f2e217ead9b08f3b2d6ab15737ab172276e8ba05dd`; Program.cs `358a330dd34a36fb1d7abcb045eb56f71770d65f7cab3f17ff9cac2c79da7f26`. Executable/source snapshots are private. No child photos or other real photos were needed.

- Windows 10 build 19045, i7-7700, GTX 1080 plus HD 630, 15.5 GiB usable memory. Edge 159.0.4402.78.
- A real V0.2 application workspace was rendered from the exact installed assembly and a synthetic 640×400 input using a native WPF render target (software-rendered UI capture only; not an inference substitute). 1240×814, SHA-256 `fa6e7878d25167e8f3d9c7154c99f7b042e459d27fddbc85959957c1afa577c5`. Verified UI values: Clarity+, 4K, JPG, 640×400 → 3840×2400, model ready. Screenshot remains private. No desktop-wide screenshot in Git.
- Default JPG uses quality 97. Input orientation precedes processing. Native uses the shipped NCNN Vulkan x4plus model named realesrgan-x4plus (4×, 256px tile, job settings 1:1:1); verify four local engine artifacts against the immutable values in the matching desktop source. General-image model binary SHA-256 `713ee713b0353afaa27976f0563a64a5043bd70b9bd8936c2e26e25ebcdbcddf`; NCNN param `35330ececcea33b6c397a72548e788d5d53becee4734c50b7fada36e89f10a86`.
- After inference native V0.2 resizes both original and enhanced images to the target, uses linear channel weighting to obtain luminance, estimates fine and broad contrast using repeated clamped box filters, compensates local brightness changes, and blends the source and enhanced pixels. Clarity+ raises contrast and gives more weight to the enhanced pixels. The strength decreases when local brightness shifts are too large. Natural and Clarity+ are distinct from the raw model output.
- The JS finishing port is byte-identical to the native V0.2 finishing method for both modes on a synthetic 67×45 pair of already-resized RGB pixel buffers: `node --test finish.test.mjs`. This isolates finishing arithmetic; it does not establish equivalence of inference, color decoding, scaling or JPEG encoding.
- A reflection-based native test harness invoked the *unmodified* installed assembly’s ProcessFile method with 2× size and PNG export. Six 96×64 generated fixtures: portrait-like geometry, fine texture, small text, JPEG artifacts, landscape, EXIF orientation 6. Twelve exports in 33.96 s process wall time (2.67–2.85 s each), all decoded, full 192×128 or rotated 128×192. This is a tiny-fixture baseline, not 4K browser performance.

## Repeat with generated-only samples

With Pillow 11.3, run `python generate-fixtures.py` in an isolated copy. To compare two actual sets of PNGs (not source/output self-comparison), run `python compare.py NATIVE_PNG_DIR BROWSER_PNG_DIR PRIVATE_REPORT_DIR`. Both modes and all six cases must exist. The report saves RGB absolute error and PSNR and displays matching 100% crops without upsampling. None of the scores alone certifies fidelity of real faces.

## Distribution and privacy

Real-ESRGAN's original x4plus weights are linked from its [upstream release](https://github.com/xinntao/Real-ESRGAN/releases/tag/v0.1.0); the [current repository](https://github.com/xinntao/Real-ESRGAN/blob/master/LICENSE) carries BSD-3-Clause code terms and the [NCNN wrapper](https://github.com/xinntao/Real-ESRGAN-ncnn-vulkan/blob/master/LICENSE) carries MIT terms. Do not assume those grants apply separately to all pretrained weights/conversions. No upstream weights, compiled model, native executable, private source or personal media are bundled. Do not rehost model assets without confirmed compatible terms.

## Reproduce the private spike

This directory is independent of the public Next.js route and has no production link. Dependencies are locked for the recorded run. With an approved local copy of the upstream `v0.1.0` general x4plus checkpoint, verify 67,040,989 bytes/SHA-256 `4fa0d38905f75ac06eb49a7951b426670021be3018265fd191d2125df9d682f1` before use. This hash was computed locally, not claimed as an upstream signature.

1. In a private copy of this directory, place the verified `RealESRGAN_x4plus.pth`. This is the only input to conversion; none of its bytes are tracked. Inside an isolated Python 3.9 environment, install `requirements.lock` and run `python convert.py`. The conversion uses PyTorch's restricted weights-only loader and strictly matches every parameter in the 23-block x4plus network. Result for the specified environment: 1,256 graph nodes, 702 tensors, 67,052,869 bytes, SHA-256 `da7e34e305aea7aa4bb80f0c211844b6f0c2963f316d28b4bd3c30570cb00063`; the runtime rejects other model bytes. Float32 ONNX and packed native NCNN/Vulkan need not be numerically identical.
2. Run `npm ci --ignore-scripts --no-audit --no-fund`, `npm test`, `python generate-fixtures.py`. For manual inspection, start `python server.py` and open its localhost port 8176 in desktop Chromium. Supply only a synthetic file. The single-photo probe restores at 2× and allows exporting Natural/Clarity+ PNG. It is not a production route or batch workspace. Stop the server after testing.
3. For the Mac gate, with the server stopped, `node bench.mjs fixtures/*`. The harness starts its own loopback-only server, blocks non-allowlisted requests, and runs 256px-core overlapping tiles with WebGPU-only model inference and GPU-backed outputs. Run `node negatives.mjs` and `node cold-download.mjs` for recovery/cold checks. The Windows hardware benchmark used headed Edge and a clean temporary profile on the physical Windows host.
4. The representative bench case uses a generated 960×640 RGB landscape at default 4K → 3840×2560, Clarity+, JPEG97. Prefix the benchmark filename with `practical` to select this case. One tiny image is not a proxy for real inference speed. Keep input snapshots private and immutable; do not include installed C#, private screenshots, weights, environments or cache directories in a PR.

## What the checks do and do not prove

The request allowlist permits only known application/model/runtime assets from the loopback origin with plain GETs and no query and no body. User input is passed from file picker → worker via local structured clone. The test is at application request level, not a device-wide packet audit. Warm offline means *already initialized* tab, not persisted cache or offline page reload. Peak memory is a sampled process-tree total including shared browser memory, not exclusive GPU usage. The final 1.8-megapixel input safety guard is an M0 experimental bound, not a supported product limit. The 1080×1620 example is within this limit; the locked desktop scope and real-photo identity/hair detail still need review.

### Re-run the Windows benchmark

From a private copy on Windows with the verified ONNX, Node dependencies and generated fixtures already present, use the normal x86 Program Files install of Edge and a visible desktop. Do not use private photos.

```powershell
node bench-win.mjs @((Get-ChildItem .\fixtures -File).FullName) .\testdata\practical-landscape.jpg
$env:OUT='win-portrait-results'
node bench-win.mjs .\testdata\practical-portrait1080x1620.jpg
```

The harness starts an ephemeral loopback application server and a fresh headed Edge, measures the browser process tree through CDP/Windows working-set sampling, and closes both at the end. It fails if its port is occupied. To repeat native comparison, retain your private V0.2 exports and use the documented `compare.py` step; the native app, models, source and screenshot are intentionally not distributed here.
