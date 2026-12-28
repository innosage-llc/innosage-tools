# Photo Restore: verified browser-only model setup

The approved Windows V0.2 model remains Real-ESRGAN x4plus. This release does not
publish pretrained tensors, converted ONNX weights, or a model proxy. At the
user's explicit Prepare model action, a separate worker downloads the exact
67,040,989-byte PTH from AMD's documented mirror of the original v0.1.0 asset,
on ModelScope, pinned to `2addd562faa69c3b152882f5337ae6c5e2f0fb75`; on transport failure only, use the identical AMD checkpoint on Hugging Face pinned to `bda69abcaf525425b371622349e975245ae090c2`. The ModelScope repository listing reports the exact original file SHA and size. Both direct browser download paths from Mac Studio reconstructed the identical accepted ONNX. The ModelScope binary resolve route (not its API repository endpoint, which fails CORS) resolves to its China CDN. AMD documents the specific archived
checkpoint as unchanged and supplies the original author's BSD-3-Clause notice.
The original release is at https://github.com/xinntao/Real-ESRGAN/releases/tag/v0.1.0;
the mirror/model-level notice is at
https://huggingface.co/amd/realesrgan-x4plus/blob/bda69abcaf525425b371622349e975245ae090c2/README.md.
The author has not separately answered the converted-weight redistribution
question in https://github.com/xinntao/Real-ESRGAN/issues/1025. We do not infer a
separate grant for ourselves to redistribute/rehost trained weights.

A successful direct publisher-model download uses two CORS GETs (ModelScope or Hugging Face and its download CDN, no credentials or referrer). A stalled transfer or transport failure can try the other explicitly disclosed exact source, but an oversized download or checksum mismatch fails closed. These services process ordinary
connection metadata. Photo selection, pixels, EXIF, filenames and results are
never passed into the model acquisition worker. The application document and
restoration worker retain same-origin-only connection policies; the only
external model origins are on the separate setup worker response policy. The
worker is terminated before initializing the inference worker. No external
scripts, session replay, cloud inference or automatic model download are used.

The originally published GitHub release asset does not provide the browser CORS
redirect chain needed for direct JS download. An explicit link to the original
publisher and local PTH import is available if the direct mirrors are unreachable.
The pinned local ONNX from the earlier review remains supported. No user is
required to install Python, select trained weights manually on the ordinary
path, or join a service. Reachability of third-party download hosts depends on
the user's network; the benchmark is not a universal China network guarantee.

## Immutable data and model recipe

- Original PTH: SHA-256
  `4fa0d38905f75ac06eb49a7951b426670021be3018265fd191d2125df9d682f1`.
- Exact approved ONNX, 67,052,869 bytes: SHA-256
  `da7e34e305aea7aa4bb80f0c211844b6f0c2963f316d28b4bd3c30570cb00063`.
- Public graph frame: gzip of the approved graph with **all 702 learned tensor
  slots zeroed**, SHA-256 `9e5f0fc95cc69cd828308794965297103514d29e0412fe985f236fe98360833f`
  (103,024 bytes). 94 tensor attributes are solely the architectural residual
  coefficient 0.2 and two nearest-neighbor upsample scale arrays [1,1,2,2].
- Public offset recipe: SHA-256 `a237c12b4726172cbbbd5ddb7e99f847983d6929b059e002a6390fb81e34fc6a`
  (17,596 bytes), exact destination offset, tensor length and stored ZIP source
  byte offset for every initializer. Source ranges were mapped by matching
  SHA-256 of each original archive tensor against the approved ONNX
  initializer. All source/destination ranges were independently checked for
  non-overlap and bounds; 66,791,948 copied tensor bytes. The source archive is
  stored (not compressed) at these fixed offsets.

Whole checkpoint length and hash are verified before copying any tensor bytes.
Graph and recipe are independently verified and bounded. No pickle, arbitrary
archive extraction, executable code or interpretation of untrusted model files
occurs. The reconstructed ONNX is hashed against the approved exact model;
the separate inference worker verifies that digest again before any inference.
The unit tests parse every graph initialiser and constant to enforce that the
published frame has no learned values. The build manifest permits only the
identified frame/recipe digests and rejects .onnx/.pth/.safetensors.

The OPFS model file is isolated from media scratch directories, using a
checksum-specific filename and cross-tab Web Lock. It is verified on every
read, and only a fully verified model is written atomically. Browser cache
denial is session-only rather than a fabricated success; users can remove the
model by clearing site data. Stop terminates the setup worker and releases
the lock; no partial model is interpreted. Reuse does not contact AMD unless
the user explicitly prepares the model and there is no valid local cache.
No universal indefinite cache, offline reload, mobile inference or model
quality/performance promise is made.

Opt-in actual browser test (outside the normal network-free gate):

    PHOTO_RESTORE_PTH_FILE=/private/path/to/verified-original.pth \
      node scripts/photo-restore-setup-browser.mjs

Use only synthetic test photos. The ordinary tests run without weights.
