# SideSend — LAN host staging pilot

## Candidate v0.3.0: single-file launcher and click-to-join

Laboratory builds are not an acceptance receipt. The known v0.2.0 staging
deployment uses an archive, terminal interface selection and individual host
approval; its launch instructions do not apply to the v0.3.0 candidate.

The v0.3.0 candidate emits two individual attachment downloads: the Windows
`sidesend-host-0.3.0.cmd` and the macOS `sidesend-host-0.3.0.command`. They
contain the reviewed local room source, do not extract/install anything, and
require an existing Node.js 22+ installation in a standard location. Mac
Chrome saved the fixture attachment without execute bits (0644) and with
quarantine, so stock Finder double-click is **not verified and expected to fail**; do not
request bypasses. Windows Explorer and SmartScreen behavior is **unverified**.
Neither direct-download launcher should be represented as production-ready.

Once launched in the foreground, the script selects the only eligible private
IPv4 interface, or fails closed if zero or several are eligible. It opens one
30-minute room without additional input. Ctrl+C or close the window to stop it.
Run it only on a trusted LAN; other compatible browsers on the selected subnet
can join. The script does not verify a visitor's identity or handle file bytes.

Guests click 「加入本地房间」 on the hosted test page. Discovery makes only one
permission-gated GET to the fixed `sidesend.local:48862` hostname (one IPv4 A
record via mDNS; no DNS-SD enumeration, scanning, network settings change, QR,
or room code). If it succeeds, the same click continues encrypted admission
without a fingerprint or host approval. Fresh P-256/HKDF/directional AES-GCM
protects room control messages from passive observers; it doesn't detect an
active LAN impostor. Verify the intended recipient in person and send only
synthetic/non-sensitive files during this trial.

Use the narrowly scoped HTTP paths and exact staging origins. No cloud signal
fallback for this flow, public DNS record, TURN, or file relay. Existing direct
route proof and explicit receiving consent still apply. Filenames and file
bytes never precede this consent. D1 may be browser permission, DNS, route, or
local service failure; the timer supports native permission waits but a missing
permission prompt does not prove the phone can reach the host.

- `node --test scripts/sidesend-lan-launch.test.mjs scripts/sidesend-lan.test.mjs scripts/sidesend-mdns.test.mjs`:
  ambiguity, allowlists, encrypted admission/isolated pairs, expiry, and mDNS.
- `node scripts/sidesend-lan-ui.mjs` on a freshly built export: OS presentation,
  fixture-based admission, cancellation, stale host and denied/missing-host behavior.
  Fake network handling is used for the permission-wait and encrypted browser
  transcript. Do not describe these as Android or Safari hardware results.
- Acceptance still requires untampered direct downloads, standard launch on
  each promised OS, stock same-LAN browser discovery, and verified two-device
  file transfer after receiver consent. Do not extend the legacy match service
  or add unrelated infrastructure to improve these checks.

## Legacy Chrome extension diagnostic (optional)

1. On a Mac or PC, open the verified staging deployment at /tools/sidesend.
   Download v0.1.1, unzip it, then go to chrome://extensions, enable Developer mode,
   and use **Load unpacked** on the directory containing manifest.json. If replacing v0.1.0, close the old host tab and remove only the older SideSend test extension before loading the new folder.
   The ZIP requires no host, tabs, native messaging, or content-script permissions.
2. Click SideSend in Chrome's extensions menu, then 创建房间. Keep its tab open.
   This tab is the room manager, **not** a transfer target. The host computer can
   join as a guest via a second tab. Close the room when done.
3. Two visitors open the same web page in foreground Chrome on the same trusted
   network, click 查找附近房间, compare the displayed room name with the host,
   then 申请加入. The host verifies each device name in person and clicks 允许.
4. Wait for 已直连, select or drop files on the intended device, then on the other
   device choose 接收 for each one and save. Try rejecting a file, reversing roles,
   and closing the room. Compare bytes or checksums in both directions.
   Files larger than 64 MiB each, folders and background sessions are out of scope.
   A room lasts at most 30 minutes and accepts eight guest sessions.

## When discovery fails

- **D1:** the page did not reach the staging match service. Check that the correct test URL and the time window are still valid.
- **D2:** service connected but no room offer arrived. Open **本房间的匹配诊断** on the host. Compare the displayed IPv4/IPv6 on the host and guest. Different families explain the lack of pairing; identical families do not prove the same egress. Zero matches alone does not identify the cause. If the host saw a match but no successful direct link, the offer or route did not finish.
- **D3/D4/D5:** an attempt reached the connection stage but no valid local path was established. Show only the visitor’s error code and the counters on the host. We do not collect IPs, device identifiers, SDP, or logs for these diagnostics.

## Boundaries

A staging-only Cloudflare Worker uses a hibernating SQLite Durable Object per
shared egress (IPv4 or IPv6 /64), accepting at most one host. Its only purpose is
guest-to-host rendezvous. Only socket attachments and the next expiration alarm
are needed. No account login, durable content store, application IP logs or
analytics. Cloudflare still processes network metadata, candidate descriptions
(including local addresses when exposed), and service requests. The service is
not an identity provider: clients outside browsers can forge Origin, shared
egress can group unrelated users and mDNS reachability is not proof of location.
Use this pilot on a trusted network and compare labels before approval.

A visitor gets the random room label only after a direct link with the host.
The host alone authorizes pairs and routes one offer/answer per approved pair.
Only selected host/host UDP candidates with no known VPN or public IP are
accepted. Both ends check the selected route before peer visibility. No TURN
or STUN servers, cloud file upload or fallback; browsers still use ICE binding
checks. The shared transfer engine has an opt-in profile for SideSend;
the older QR protocol is unchanged. Only the size and random offer ID
of each file reach the chosen receiver before consent. The filename and
digest follow acceptance. The receiver explicitly saves the verified file.
Save completed files immediately before leaving. Temporary (OPFS) cleanup is
best effort, not secure erasure on browser crashes. Host closure, revocation
or lease expiry stop transfers. A missing heartbeat closes clients after 75 s;
the Worker supplies a hard shared deadline, never more than 30 minutes.

This is not an Apple AirDrop implementation. Browsers need compatible WebRTC
statistics, mDNS or private IPv4/ULA host candidates and UDP connectivity. VPNs,
OS privacy settings, client isolation, split egress, blocked workers.dev access
or an unsupported browser can prevent discovery. A browser may not expose a
usable LAN route. No request for microphone/camera access is required.

## Reproduction and deployment

- npm ci and the normal Tools gatekeeper build the deterministic ZIP as a release
  asset, run the Worker/SDP tests, and verify no unsolicited connection on load.
- With the exported app, run node scripts/sidesend-local.mjs. In a separate terminal:
  SIDESEND_LOCAL=1 node scripts/sidesend.e2e.mjs http://127.0.0.1:8798/tools/sidesend
- Run node scripts/sidesend.e2e.mjs https://staging.innosage-tools.pages.dev/tools/sidesend
  against the actual staging candidate. Use Playwright Chromium (full browser,
  not shell). This checks the installed extension's host page and OPFS Save
  flow, not a real toolbar click. SIDESEND_SCREENSHOTS=1 captures synthetic-profile test screens.
  SIDESEND_TEST_ICE=1 uses Chromium synthetic-device test flags to make local
  interfaces available in isolated headless profiles; report this separately
  from a default-browser or physical two-device check.
- The dedicated staging worker is described by workers/sidesend/wrangler.jsonc.
  A REVIEW_START binding (epoch milliseconds as a string) is required. The
  Worker refuses room creation, drops visitors and stops matching after 24 h.
  Publish only to that Worker and deploy the static site via the existing Tools
  staging runbook. Check the ZIP digest against release-assets.json and verify
  the Worker rejects unauthorized browser origins. No production migration,
  DNS change, public extension listing or automatic production deployment.
