# SideSend — LAN host staging pilot

## v0.3.9 candidate: keep the sender’s original filename
Download the matching 0.3.9 launcher. Host and both browsers must use the same staging release. The intended recipient sees the authenticated source basename before Accept; the host forwards an opaque encrypted header, not a plaintext filename. File bytes are not read or sent before the receiver opens a writable destination. The picker defaults to the original name (including Unicode, spaces, case, and compound extensions); no normalization, extension inference or automatic overwrite is done by SideSend. If the receiver changes the name or the picker applies filesystem-specific rules, the completion row shows the actual selected name. For previously guarded active extensions such as .sh the receiver sees the original and a warning explaining the safe .download suggestion. Paths, control characters and bidi overrides are refused, not silently rewritten.

## v0.3.8: live sending and writing speeds (earlier candidate)

Use the matching v0.3.8 launcher from the SideSend page; older launchers cannot
join the new protocol. The save-before-send
workflow and trusted-LAN boundaries below are unchanged. Keep the host and
both browsers in the foreground; a room ends 30 minutes after launch.
The previous staging baseline is PR #172, commit
`44cdc1700788bce6831ff457880a2d58a0f1ecfc` (launcher v0.3.7, Tools v0.1.29).

The v4 helper pairs a pending push and pull immediately, without fixed sleeps
on a healthy transfer. Only one encrypted 512 KiB data frame can be waiting
per transfer. A single frame upload ends after 3 seconds with no body bytes or
15 seconds total. An unmatched request returns an explicit no-consumption
wait after 1.5 seconds; an interrupted ambiguous request is not replayed.
Waiting does not renew the transfer inactivity or room deadlines. This is a
trusted, host-only relay: it forwards ciphertext, but it is not a defense
against a hostile host. Browser writes, routing, and a final save receipt are
separate from one another.

Both sides display the byte count and estimated recent speed during a transfer:
- **Sender:** counts plaintext bytes confirmed by the host after the recipient
  advances its write stream. That is not the recipient’s final save receipt.
- **Receiver:** counts plaintext bytes after the browser's file writer accepts
  each write; this is not a completed file or a raw disk benchmark. Verification
  and file commit still come after the last data block.

The speed is calculated from recent completed bytes, not Wi-Fi link rate.
Network load, per-transfer framing, encryption and disk writes all affect
it. Short transfers may finish before there is a meaningful rate. A stall
shows a wait message instead of the last speed, and reconnecting, finalizing
and completed transfers don't display a live number. No extra network requests
are made to measure speed.

**Staging checks:** transfer a multi-chunk synthetic file and see nonzero
rates and increasing byte counts on both ends, then verify exact saved bytes
and SHA-256. Deliberately suspend receiving writes to observe an honest wait
state, then release the writer and observe progress. An aborted, completed or
reconnecting transfer must not show stale speed. Report simulated Chromium
instrumentation separately from real browsers/disks over a physical LAN.

## v0.3.7: receive directly into a chosen file (earlier candidate)

Use the launcher linked from the staging page for a staging room. Public and
staging launchers accept different web origins. A v0.3.6 host cannot serve this
new transfer protocol: stop the old launcher and start the matching v0.3.7
download. Mac: unzip and run the launcher; Windows: one .cmd. Both require
Node.js 22+ but no npm install. Do not bypass browser or OS protections.

1. On the same **trusted LAN**, keep the launcher running and both browsers in
   the foreground. On each device open SideSend and click **加入本地房间**. The
   host laptop can also send/receive by joining in its browser. If nearby
   discovery fails, use the host's short LAN address or pinned invitation.
   Compare the temporary device codes in person: they do not prove identity.
2. Click **选择文件** beside the intended recipient. Choose one file, not a
   folder. SideSend has no fixed per-file size cap; this is **not** a promise
   that every file can finish. Check free space and allow time for both LAN and
   disk I/O before the room's 30-minute expiry (from host startup, not from
   joining or offering). Ask the host to open a fresh room before offering a
   large file if the current one is close to expiry. Transfers need an active
   host, a live room and both pages; they do not resume from partial data.
3. The offer shows only the sender alias and byte count. Choose **拒绝**, or
   **接收并选择保存位置** to choose a local file. Because the original name is
   not sent before acceptance, the dialog suggests `SideSend-received.bin`;
   agree the name/extension with the sender and enter it in the dialog. The
   sender’s sanitized filename is shown only after acceptance, separately from
   the chosen saved filename if different.
   Canceling the picker does not accept an offer or start file-content transfer.
   If this browser cannot choose a file for writing, there is no Accept button
   and no temporary download fallback. Rejoin in a supported desktop Chrome or
   Edge, then ask for a new offer.
4. Once the destination is writable, the sender encrypts and streams chunks.
   The trusted host forwards bounded ciphertext through RAM, not disk or a
   cloud service. The receiver writes and hashes incrementally. Only matching
   length and digest allow the receiver to finish the write. Wait for
   **已校验并保存到所选位置**; no second download is necessary. If the file
   was saved but the sender's notification could not be confirmed, check the
   named file and tell the sender before retrying. The sender may separately see
   an unknown delivery outcome if the final save receipt is missing after the
   trailer was sent. Ask the receiver to check their selected file before
   offering it again; the lack of a receipt does not prove failure. A failed or canceled transfer
   before commit does not replace an existing file's contents. Some OS/browser
   combinations may leave an empty newly selected file.
5. A temporary loss pauses new offers for up to 12 seconds while the room
   reconnects; an unfinished transfer must be sent again. Once local commit
   starts it cannot be canceled. A saved file stays on disk after the room
   closes or the page is reloaded. Do not confuse the on-screen session record
   with a file listing.

**Staging checks, not verification claims:** verify package hashes, older host
rejection, no file payload on reject or picker cancellation, no Accept on an
unsupported receiver, and one >64 MiB synthetic file saved under the chosen
name with matching SHA-256. Exercise slow writes, failure before commit,
a canceled transfer and a lost acknowledgement after close; check the actual
selected path and the receiver/sender states. Compare previously existing file
contents on abort. Report test-adapter, real browser/OS picker and physical
two-device results separately. Do not claim Windows or iPhone acceptance based
on emulated user agents. For “D1,” check the launcher, site, LAN and normal
browser local-network permission; do not disable safeguards.

## Historical v0.3.6 candidate: nearby LAN file transfer with temporary reconnect

Use the staging launcher advertised by `/tools/sidesend` for staging. The
production page on the dedicated Tools origin advertises separate public
launchers; do not mix these environments. Mac's ZIP contains the launcher and a
README; Windows is a single `.cmd` download. Both require Node.js 22+ with no
npm install. Keep the foreground launcher open. Do not bypass OS warnings.

1. Both laptops open SideSend and click **加入本地房间**. The laptop running the
   launcher must join in a browser tab if it needs to receive or send. No
   extension, code or QR is required when nearby discovery works. The host's
   short address and optional pinned mobile QR remain available as fallbacks.
2. Match the intended recipient's temporary device code in person. In that row
   use **选择文件** to send a request for one file (maximum 64 MiB); there is no
   route-selection step. The receiver initially sees only the sender alias, count
   and size, and can choose **接收文件** or **拒绝**. No filename, digest or file
   bytes precede the receiver's acceptance.
3. File bytes travel encrypted via the local room helper by default. The helper
   buffers bounded ciphertext in memory; it does not write a file or relay to a
   cloud service. The receiver's browser temporarily stores received chunks and
   offers **保存文件** only after verification. Trusted LAN and trusted helper
   are required: device codes are not identity verification, and the helper is
   not authenticated as a physical person.
4. A brief connection loss keeps the room visible for up to 12 seconds and
   pauses new sends and accepts. Cancel remains available. A file already
   verified can still be saved during that pause or after the room ends,
   without contacting the room. An invalid session, closed room or expired
   retry window will not reopen. Save or clear the local verified copy before
   leaving, reloading or joining again; unfinished files are never saved or
   automatically resent.

D1 means no usable local host response was verified. Check the correct script
and host origin, whether the script is still open and both devices are on a
trusted shared network, and respond to the browser's genuine site-level
permission prompt if one appears. Do not substitute a cloud rendezvous service
or disable browser protections. For D2 or a permanent disconnect, follow the
displayed expiration/rejoin guidance; do not infer a network or identity cause
from the code alone. The extension and device-to-device WebRTC flow below are
historical only; neither is exposed by v0.3.6.

Before calling this ready, verify the exact exported scope and package digests,
one deliberately rejected synthetic offer (zero payload), and one accepted
multi-chunk file (download byte count and SHA-256). In a controlled short
outage, verify send/accept are disabled while reconnecting, completed download
remains accessible, and recovery does not prompt for new approval or start a
new transfer automatically. A stopped/expired host removes active peers and
transfers; verify that an earlier completed file still saves without a network
request. Report
fixture vs stock Chrome/device evidence separately; do not infer Windows,
iPhone, or publisher approval from an isolated browser test.

## Historical receipts for earlier staging builds

The sections below describe earlier builds and their original diagnostics, not
the current v0.3.9 flow. The legacy extension, cloud match route and WebRTC-only
steps are no longer active in the candidate UI.

## v0.3.1 candidate: passive room diagnostics

Laboratory builds are not an acceptance receipt. The known v0.2.0 staging
deployment uses an archive, terminal interface selection and individual host
approval; its launch instructions do not apply to v0.3.x. v0.3.0 is the current
staging baseline. v0.3.1 changes diagnostics and artifact labels, not the room protocol.

The v0.3.1 candidate emits a macOS `sidesend-lan-mac-0.3.1.zip` containing
only `start-mac.command` (Unix mode 0755) and a short `README.txt`. Extract it
and try opening the launcher. The documented foreground Terminal entrypoint is
`sh start-mac.command` from the extracted directory. Windows downloads one
`sidesend-host-0.3.1.cmd` directly; Explorer/SmartScreen launch is unverified.
Both use the embedded room implementation, a standard preinstalled Node.js 22+,
and no npm dependencies. Never bypass a system security warning. The ZIP
preserves executable-mode metadata, unlike the discarded raw Mac attachment.

Once launched in the foreground, the script selects the only eligible private
IPv4 interface, or fails closed if zero or several are eligible. It opens one
30-minute room without additional input. Ctrl+C or close the window to stop it.
Run it only on a trusted LAN; other compatible browsers on the selected subnet
can join. The script does not verify a visitor's identity or handle file bytes.

The v0.3.1 foreground console reports only aggregate TCP connections, parsed
HTTP requests, application-generated 4xx responses, finished /hello responses,
Node clientError events (with fixed header-overflow and other-parser
buckets), and closures before a parsed
request. It has an initial line and at most
seven changed samples in the first two minutes, at five-second intervals. No
IP, host/device identifiers, headers, content, file names, persistent logs or
uploads. Any /hello response includes an intentionally rejected no-Origin
navigation (403); server-side finish does not prove the client received it.
The counters cannot identify the user responsible for any event, so compare
before/after a single agreed test in an otherwise quiet room. Do not restart
an existing user's room merely to collect these diagnostics. A raw parser
rejection does not count as a parsed request or an application 4xx. The original
empty-close wire behavior on clientError is unchanged. Error messages, raw
packets and raw error codes are never logged.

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

## Legacy Chrome extension diagnostic (historical)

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

## Legacy match-service error codes (historical)

- **D1:** the page did not reach the staging match service. Check that the correct test URL and the time window are still valid.
- **D2:** service connected but no room offer arrived. Open **本房间的匹配诊断** on the host. Compare the displayed IPv4/IPv6 on the host and guest. Different families explain the lack of pairing; identical families do not prove the same egress. Zero matches alone does not identify the cause. If the host saw a match but no successful direct link, the offer or route did not finish.
- **D3/D4/D5:** an attempt reached the connection stage but no valid local path was established. Show only the visitor’s error code and the counters on the host. We do not collect IPs, device identifiers, SDP, or logs for these diagnostics.

## Legacy extension boundaries (historical)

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

## Legacy pilot reproduction and deployment (historical)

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

## v0.3.2 optional invite-link fallback (Chrome pilot)

Auto-discovery remains the first option. If it fails, use the most recent link
shown by the foreground v0.3.2 host. Send it only to a person you trust on the
same trusted network; copy the complete URL and do not post it publicly. Chrome
needs ordinary permission for the site to access the local network. The
recipient must click 加入邀请的房间, and later accept each incoming file.

The fragment is stripped on arrival and retained only in that tab's memory.
The private address and bearer invitation are not part of an HTTPS request to
the hosted site. A narrow same-origin service-worker scope creates a one-use
transport frame with a CSP allowing only the chosen private IPv4 and SideSend
port. The host key must match before the bearer invitation is sent through the
existing encrypted LAN protocol. The host authorizes the link for a maximum of
eight minutes for new joins; active room deadlines still apply. The scoped
worker has no LAN fetch handler, persistent storage or signaling/file relay.

If the browser rejects the local request, permission stays denied, the bridge
cannot start, or a private route cannot be proven, the fallback must stop.
Never use browser flags, a broad CSP, a WAN route or automatic receive. The
room does not establish a person's identity. Android room admission and physical
guest-to-guest transfer are separate gates; do not infer either from a successful
GET or browser fixture. iPhone Safari and Windows Explorer are unverified.

## v0.3.3 explicit LAN host-forwarding option

A failed direct connection does not start a transfer. If both available room
guests have failed their direct route, choose **使用房主中转** and select a
single file, up to 64 MiB. The recipient sees the sender's temporary device
code and file size only, then chooses **接受中转文件** or **拒绝**. No
file name, hash, or payload goes to the peer before acceptance. Verify the
device code in person; it does not authenticate physical identity.

The legacy direct WebRTC route and LAN proof are unchanged. The alternative
forwards pairwise encrypted chunks on one fixed endpoint of the same trusted
local room helper, with an original Origin/Host/source binding and per-role
HMAC envelope. Host memory holds at most one encrypted 96 KiB frame per transfer
and no disk copy. The helper can see metadata such as byte sizes and timing.
It brokers unauthenticated peer keys, so this is a trusted-helper pilot, not a
claim of protection from a malicious helper. A recipient's browser uses bounded
temporary storage and exposes Save only after the full SHA-256 and current-room
completion acknowledgement. If the helper or either guest goes offline, cancel
or expires, incomplete data is discarded and does not resume; ask them to
keep both tabs and the Mac/Windows helper open. Old host scripts retain direct
mode, but do not advertise forwarding. There is no cloud, TURN, or WAN fallback.

Acceptance: exercise a reject and confirm zero requests carrying payload, then
accept a new synthetic multi-chunk file on an actual Android/Mac room and compare
the receiving byte count and SHA. Do not mistake loopback fixture assertions for
ordinary physical LAN verification, or claim Windows/Safari native behavior
from Chromium presentation tests.

## v0.3.4: nearby laptops, optional short address, optional phone QR

- Start the current host launcher. Both laptops use **加入本地房间**; no address or QR is required for nearby discovery.
- The same-machine host browser displays an address like `192.168.0.13:48862/sidesend` (example only). If another device cannot discover the room, open the copied HTTP short address in its browser and then select **加入本地房间**. If a browser warns about the LAN HTTP page, do not bypass it: use nearby discovery or the pinned link.
- For a phone, the host can explicitly display the mobile QR. Its image is generated locally using the original pinned invite and its actual expiry. Do not share it outside the trusted LAN.

The exact local `/sidesend` GET redirects to one allowed HTTPS origin with a private IPv4 locator in the fragment, with no key, secret or file. The hosted app clears the fragment and does not contact that node until explicit acceptance. The short locator is open-room admission on a trusted same subnet, like nearby discovery, not host authentication or room pinning. A replacement room at the same address may be different. The original approved-Origins/subnet/Host checks, encrypted admission, full pinned invitation, direct-first route and per-file acceptance are unchanged. Windows and iPhone/browser execution need independent physical evidence.

## v0.3.5 release wiring: separate browsing origins

The same static release export is staged and promoted without rebuilding. Only
`https://innosage-tools.pages.dev/tools/sidesend` runs production SideSend. The
corporate site's canonical tool page is a fixed, user-activated handoff to
that exact dedicated Tools page; it does not mount a LAN client, request LAN
permission, forward an incoming fragment, offer a launcher, or run a room.
The two approved staging sites retain their staging behavior. Other origins,
including the immutable/hash preview, cannot start LAN operations.

Staging and public launchers are built deterministically from the same source
but are separate downloads. A staging launcher accepts only the two exact
staging Origins, and a public launcher accepts only the exact dedicated
production Origin. Each pins its own short-address HTTPS destination and full
invitation target; using the wrong launcher fails rather than falling back.
No new DNS, cloud service, tracking or all-company LAN allowlist is needed.

Before publishing: stage the exact export, verify stage Mac/Win links and
company/production origin behavior in the isolated export browser fixtures,
and obtain explicit acceptance of that exact artifact. After a separately
authorized promotion, verify both the corporate handoff and dedicated public
page, the exact downloadable production package digests, and fresh production
Chrome LAN permission/join and one accepted test file before claiming the new
production flow works. Stage site permission cannot authorize the new origin.
