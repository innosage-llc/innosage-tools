# InnoSage DevTools

InnoSage DevTools is a free, open-source collection of browser utilities for QR codes, documents, audio, images, recordings, and video. The canonical collection is available at [innosage.co/tools](https://innosage.co/tools).

## Which tools are included?

| Tool | What it does |
| --- | --- |
| Text to QR Code | Encodes ordinary text in a scannable PNG. |
| QR File Transfer | Pairs two browsers for direct messages and file transfer. |
| Video Scissors | Cuts MP4 video and exports still frames. |
| Visual Remix | Edits scenes locally and supports optional agent workflows. |
| URL to QR Code | Turns a link into a phone-ready QR code in the browser. |
| Markdown to PDF | Converts Markdown into a clean, print-ready PDF. |
| Audio Splitter | Splits large audio files into smaller chunks by target size. |
| Photo Restore (review) | Restores opaque JPEG/PNG locally in supported desktop WebGPU browsers; first use downloads the exact verified upstream checkpoint from AMD’s pinned ModelScope distribution (Hugging Face fallback) and caches the reconstructed ONNX locally. An official PTH download/local import fallback is provided. Model download hosts/CDNs receive normal download connection data, no photos or filenames; the model cache is best-effort and can be cleared via browser site data. Native 2K/4K long-edge presets preserve aspect ratio; 2× is bounded by a 4096-pixel source long edge and 36 MP output. |
| Image Joiner | Crops and joins two images into one downloadable image. |
| SVG to Image | Converts SVG files into high-resolution PNG or JPEG images. |
| A/V Recorder | Records audio and video directly to local disk. |
| Meeting Fixer | Adds an amendment to an incomplete meeting recording and combines the files. |
| Video to GIF | Converts videos into optimized GIFs with practical size presets. |

## Are InnoSage DevTools private?

Local tools process files in your browser. The [Source & release page](https://innosage.co/tools/source) describes release verification and which network activity is outside the tool code. Text and URL QR codes contain the original information. Anyone who scans one can read it. Use a password manager for passwords, recovery codes and API keys.

Keep the loaded tab open for offline use. QR generation, joining images, SVG conversion and Markdown preview work after loading. Media processing can fetch additional code from this site when you begin. File Transfer starts network discovery through Google STUN after you choose to pair. The other device receives messages and file offers directly. Optional agent workflows may share content you approve.

Tools routes exclude product analytics and session replay. Cloudflare processes requests for delivery and security. The [company privacy policy](https://innosage.co/privacy) covers the wider site and its services. See the [per-tool verification report](https://github.com/innosage-llc/innosage-tools/issues/158) for the tested release and limits.

## How do I run the collection locally?

Install the dependencies and start the Next.js development server:

```bash
npm ci
npm run dev # ordinary development needs no Infisical login
```

Open [http://localhost:3000](http://localhost:3000) in a supported browser.

## How do I validate a change?

Run the repository's required quality gates before opening a pull request:

```bash
npm run lint
npm run build
npm run test:seo
```

## How do I deploy?

Use the same operator interface as Draft while retaining Cloudflare Pages:

```bash
npm run deploy:staging
npm run deploy:verify:staging
# Only after accepting that exact staging candidate and approving production:
npm run deploy:production
```

The [local-only release service](docs/runbooks/tools-deployment.md#local-only-release-service-recommended-activation-pending) is the recommended agent-native route after separately approved activation. The commands above are the existing legacy operator path.

The staging command prints its immutable Pages URL. Open its `/tools/recorder`
path; no custom staging domain is needed. Merge-to-main does not publish
production. See [the deployment runbook](docs/runbooks/tools-deployment.md) for
version tags, retained artifacts, CI invocation, promotion and rollback.

## Can I contribute?

Yes. This public repository contains the source code for InnoSage DevTools. Issues and pull requests are welcome; keep changes focused, test them locally, and preserve browser-first file processing where practical.

## Who maintains InnoSage DevTools?

InnoSage DevTools is maintained by [InnoSage LLC](https://innosage.co), a two-person, privacy-first software studio building tools for writing, focus, video creation, and browser-based workflows.

- [Canonical tools collection](https://innosage.co/tools)
- [InnoSage engineering blog](https://innosage.co/blog)
- [InnoSage product portfolio](https://innosage.co/#products)

## License

InnoSage DevTools is available under the [MIT License](LICENSE).

### Text to QR Code

Open `/tools/qrcode`, paste text, and scan the QR with your phone. Pasted text stays in the browser. Anyone who scans the QR image can read its
contents. Use ordinary text and keep private content out of the address bar.

After installing the locked dependencies (the native gate also prepares the
BYOS and Worker dependencies), run the real-browser QR round-trip check:

```sh
npm run build
npx --no-install wrangler pages dev out --ip 127.0.0.1 --port 8797
# In a second terminal:
node --test scripts/qrcode-browser.test.mjs
```

Set `QR_TEST_CHROME_CHANNEL=chrome` to use installed Chrome if Playwright's
bundled Chromium isn't installed.
