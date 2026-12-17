# SideSend — LAN script staging pilot

The default v0.2.0 host is a foreground script, independent of the legacy Worker.
Open the canonical staging SideSend page on desktop, download the appropriately
labeled Mac or Windows archive, and review/extract it. The script requires an
existing Node.js 22+ installation (manual official installer only; no bootstrapping).
Choose one trusted RFC1918 IPv4 interface when prompted. In the extracted directory
run `sh start-mac.command` on macOS, or run `start-windows.cmd` in Windows. It starts
one 30 min room and does not change system security settings.

Guests open the same hosted page (no install, QR, IP address, or room code entry)
and click 查找本地房间. That makes one permission-gated GET to the known
`sidesend.local:48862` hostname; the host advertises a single A record via mDNS,
not a browser DNS-SD enumeration or subnet scan. Confirm all four fingerprint
groups shown in the host terminal against the guest web page. A mismatch is a
stop, not a retry with a weaker path. After the guest applies, the terminal shows
their random 6-character alias. Verify it in person and type `allow ABCDEF`.
The other guest follows the same flow; the host may open the hosted page as a
guest but does not itself transfer files from the terminal. When direct links
are verified, each receiver explicitly accepts before saving the file. Type
`quit` to close. No file relay, cloud fallback, TCP/TURN, system service or
firewall changes. A per-room fingerprint anchors P-256/HKDF/directional AES-GCM
control messages on the local HTTP connection; bare mDNS and a valid CORS
Origin are not identity proofs. Use only trusted LANs. Scope is staged,
one-room IPv4 trial, no guest Wi-Fi isolation; Windows and mobile must be
verified separately.

- `node --test scripts/sidesend-lan.test.mjs scripts/sidesend-mdns.test.mjs`: HTTP
  allowlists and WebCrypto transcript; mDNS exact target, packet bounds,
  conflict and rate limits.
- `node scripts/sidesend-lan-ui.mjs` on a built export, or pass the exact stable
  staging URL to exercise hosted OS selection and versioned downloads. This
  fixture intentionally aborts the one local discovery request to verify
  unavailable-host UX, with no leaked room/peer information.
- Establish real stock browser host reachability and click-time Local Network
  Access on the same trusted LAN, then require a genuine approved guest–guest
  file transfer and matching digest before calling it ready. Safari may block
  hosted HTTPS-to-local HTTP despite resolving the hostname. Neither a direct
  DNS/curl probe nor synthetic Chrome networking proves the phone browser path.
- Browser diagnostics distinguish no local service/permission (D1), encrypted
  session lost (D2), and local ICE unavailable or rejected (D3/D4). The old
  extension below has different early-stage meanings for D2/D5.
- Do not renew the legacy Cloudflare Worker or add public DNS, certificate
  bypasses, remote pair routing, or cloud data relays for this pilot.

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
