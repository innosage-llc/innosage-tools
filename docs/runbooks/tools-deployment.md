# Tools staging → production

Tools uses Next.js static export (`out`) and the existing Cloudflare Pages
project `innosage-tools`. Do not move it to Firebase or create a parallel release
platform. The npm operator interface and successful deployment tags follow Draft;
the thin product-owned adapter replaces the old branch-inferred local deploy.
No private agentic-core checkout is required by this public repository.

## Targets and authorization

| Operator target | Infisical context | Pages branch | Pages environment | URL |
| --- | --- | --- | --- | --- |
| staging | staging | staging | preview | Printed immutable deployment URL + `/tools/recorder` |
| production | prod | main | production | `https://innosage.co/tools/recorder` |

Local branch does not select the target. Pages must still report production branch
`main`; the adapter checks this before uploading. The static app has no runtime
service bindings. `public/_redirects` makes `/tools` routes and prefixed Next.js
assets work on direct Pages URLs, while the existing production proxy remains
unchanged. Standard staging runs reuse the existing project and do not change
DNS or proxy settings. The separate [hosted privacy check](#hosted-privacy-check)
also uses a staging-only custom hostname in the production Cloudflare zone.

Read-only provider inspection on 2026-10-09 confirmed this mapping, production
and preview deployment history, and empty preview/production env-vars. The
inspection also returned `source: null`: this is a direct-upload project, not a
Git-connected project with an independent production-on-push trigger. The adapter
rejects a future Git connection unless its automatic production deployments are
explicitly disabled. No provider setting change was needed for this delivery. Prior
production deployment ID was `09f2a67e-e313-4f73-832e-4b576160bbc2`; capture the
live prior ID at each subsequent release rather than assuming this stays current.
Historical deployments marked dirty cannot prove exact Git-source identity.

Engineering review and native `scripts/auto-merge-ci.sh` authorize integration,
not production. Pushes/PRs to main run checks only. Founder staging acceptance
and separate production permission are required; running the production command
is the operator's action under that permission, not an approval mechanism itself.

## Local-only release service (recommended, activation pending)

Ordinary development uses `npm ci`, `npm run dev` and the native
`bash scripts/gatekeeper.sh`, without an Infisical login. Only the explicit
`npm run dev:with-secrets` opt-in uses the legacy secret wrapper. The usual
read-only/static tools do not need production credentials.

The [protected local release identity runbook](tools-local-release-identity.md)
describes the independently authorized Mac Studio service, separate staging and
production machine identities, and synthetic integration tests. The new local
lane uses the existing Pages project and deployment adapter, no GitHub Actions
execution or hosted minutes. It is **not live until activation has demonstrated
actual separate-UID custody, trusted key setup, scoped authentication and safe
host execution**. No identity, permission, tool installation or workflow setting
is created or changed by this implementation. The current legacy Actions
workflow still triggers on PRs to main/main pushes; do not submit or merge a
local-only PR until the owner approves a safe workflow retirement decision and
checks any in-flight release dependency. Do not bypass CI with skip markers.

### Exact local artifact and approval procedure

1. In a clean disposable checkout of the exact reviewed source, run the native
   full gate, build and SEO checks without any deployment secret. `npm run
   deploy:prepare:staging` retains `out` + records under `.deploy/releases/<SHA>/`
   without a Cloudflare request or git push. Do not invoke this preparation in a
   secrets-injected shell. Independently verify the native gate and review against
   that source tree and exact retained bytes. The trusted service imports a fresh
   checkout from the fixed origin (never a caller-provided `.git`, index, config,
   hooks or executable dependency), validated artifact and evidence manifest into
   its inaccessible service-owned root; deny symlinks, uncontrolled paths, writable
   ancestors, and untrusted alternate executables. Recompute all hashes there.
2. The trusted service stores canonical JSON `local-gate-receipt.json` beside
   `out/`, containing exactly `{kind:"innosage.tools.local-gate/v1",
   sourceRevision,sourceTree,configHash,buildHash,assetManifestSha256,
   artifactTreeSha256,nativeGate:"PASS",independentReview:"PASS",reportSha256}`.
   `artifactTreeSha256` is the additional length-framed hash of *all* artifact
   entries including `release.json`; retain the original report bytes separately.
   These are verified evidence, not caller-supplied PASS labels.
3. Submit only `{operation:"staging",sourceRevision:<full SHA>}` to the separately
   installed staging-profile worker. It automatically obtains a short-lived
   credential, permits only the sealed preview upload, records its protected
   attempt before upload, then checks one unique new provider deployment (not a
   historical one), exact immutable URL and full existing asset verification.
   Repeated/uncertain attempts are blocked until operator readback reconciliation;
   never overwrite an existing accepted staging receipt or blindly reupload.
4. Check the actual immutable staging app, hosted privacy and exact product
   acceptance. The trusted operator retains `local-hosted-evidence.json` with
   exactly `{kind:"innosage.tools.local-hosted/v1",sourceRevision,sourceTree,
   deploymentId,assetManifestSha256,browserPrivacy:"PASS",productAcceptance:"PASS",
   reportSha256}`. These canonical evidence files and their raw report bytes are
   held separately from publicly served `out/`. The service's independently
   authorized `attestStaging` function re-reads the actual preview, all listed
   assets, provider metadata, and raw release record bytes; its protected Ed25519
   staging signer issues `release-provenance.json` binding these exact digests.
   Do not re-sign an existing provenance envelope or assert evidence not verified.
5. Integrate only approved code through native CI and permitted merge. Pin the
   exact actual remote main revision and tree; squash main may differ in commit
   ID but its tree must equal accepted candidate. An **independently controlled
   Founder approval signer**, not the engineering agent or staging signer,
   records explicit authorization, exact provenance digest, current main and
   previous good production deployment, a unique random nonce and bounded
   expiry (maximum 24h). Retain canonical `production-approval.json` in the
   protected folder. The signer must authenticate the actual owner's decision
   via an approved channel; an arbitrary message, guessed approval or agent
   assertion is not permission. Agent never sees either private signing key.
6. Submit `{operation:"production",sourceRevision:<accepted full SHA>}` to the
   deployed protected local service. Authentication occurs only after the signed
   candidate and GO checks. The fixed adapter re-reads source/artifact, pinned
   signers, exact actual preview and previous production before one atomic
   single-use reservation. It uploads *those same retained bytes* to `main`,
   captures the rollback ID, verifies immutable and canonical release records,
   writes a durable pending verified production receipt then marks the protected
   nonce complete. No build, package installation or arbitrary command with
   secrets. It publishes the release record, asset manifest and local provenance
   as GitHub Release assets (GitHub git/API publication is not a workflow run).
7. On failure, inspect protected state and live provider identity. A reserved
   nonce or global pending marker with an uncertain upload blocks **all** new
   production attempts, even fresh approval. Only independently authorized
   operator reconciliation may resolve it; never clear it from an agent shell.
   When a verified receipt and completed ledger agree with active production,
   `resume-production` through the same protected service verifies the original
   signed approval at reservation time and only completes publication, with no
   additional upload. If current main advanced after that upload, this historical
   publication is not approval to deploy newer bytes.

The code intentionally does not start a daemon, configure a socket, create a
Keychain item, provision access tokens, or install the host runtime. See the
one-time activation and credential lifecycle procedure in the linked runbook.
Only a dedicated service principal with independently verified agent denial,
protected startup configuration, binaries/runtime and ACLs can execute it.

## Legacy local staging

Prerequisites: Node 22+, locked npm dependencies, git/gh, Infisical login with the
existing Tools project context. No credential values should be passed in commands.
The selected context supplies `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
If present, `CLOUDFLARE_PAGES_PROJECT` must equal `innosage-tools`. Injection covers
both build and upload; project selection is resolved after injection.

```bash
npm ci
npm ci --prefix workers/video-scissors-mcp --ignore-scripts --no-audit --no-fund
npm run deploy:staging
npm run deploy:verify:staging
```

The static consent page imports shared Worker UI types. Install that isolated
locked dependency graph before a standalone deployment build; the native gate
already does so. CI installs it in the staging job as well because the checks
job's dependencies do not carry across jobs. This installs build-time types and
does not activate or contact the MCP service.

Start from clean reviewed source. The adapter builds, checks SEO, and retains an
identified export under `.deploy/releases/<FULL_SHA>/out/`. `release.json` includes
source revision, package version, staging tag, build SHA-256, configuration SHA-256, asset
manifest SHA-256 and build time. The tree hash excludes this manifest to avoid a circular hash.
The adapter reuses the retained artifact on staging retries without rebuilding.

After upload, provider metadata must match the exact SHA/preview branch, a clean
commit and successful deployment. For current exports the verifier matches the
served asset manifest digest and checks document, JavaScript, stylesheet, font
and bundled codec bytes on the immutable Pages URL. Canonical-host verification
checks the same static asset bytes. The separate hosted privacy check covers edge
changes to HTML. Older manifests retain the original route and asset smoke check.

`.deploy/latest-staging.json` records the URL, environment, deployment ID, version,
hashes, time, checks, tag and prior production ID. Retain this receipt together
with the artifact. Only after verification succeeds is the success tag pushed:

```text
deploy/staging/<SOURCE_BRANCH>/v<VERSION>-<SHORT_SHA>
deploy/production/main/v<VERSION>
```

Staging tags include SHA so ordinary staging work need not bump every time. Prepare
the release version once before final staging acceptance (`npm version patch
--no-git-tag-version`, review synchronized package/lockfile changes, PR and native
gate). Do not bump again after acceptance merely to promote. Tags are audit
pointers, not a release lock system. A version tag pointing to another revision
requires a new reviewed version; it must not be overwritten. Repeating the same
exact revision can reuse its tag.

## Legacy CI staging (do not dispatch for local-only work)

GitHub Actions `Tools checks and staging deploy` supports manual staging dispatch
only. The native checks job also runs on manual dispatch; staging depends on its
success. It uses existing GitHub Cloudflare secrets with the same adapter:

```bash
gh workflow run deploy-tools.yml --ref <REVIEWED_REVISION_OR_BRANCH>
```

The job uploads `.deploy/` as `tools-staging-candidate-<SHA>` (hidden files included)
so the exact receipt/export can be restored to a clean checkout of that SHA.
The direct `deploy:execute:*` scripts are for an already injected secret context;
they do not select or create secrets themselves. CI does not expose a production
dispatch option. Do not run old main-push deployment workflows from old revisions.

## Verify the build

For a local signed release, download `release-provenance.json`, `release.json`
and `release-assets.json` from its GitHub Release. Obtain the Ed25519 SPKI public
key via the separately trusted pinned-key distribution; never trust one supplied
with the candidate/release. Run locally:

```sh
node scripts/deploy-local-verify.mjs <pinned-SPKI.pem> release-provenance.json release.json release-assets.json
```

This proves the pinned signature, source/build identity and exact two record
bytes. It does not prove every served asset, private gate/hosted evidence,
Founder approval or current production identity by itself; verify those according
to the receipt and provider checks. For an already accepted **legacy** GitHub
Actions-attested release, verify using its original signer below. Never convert
missing/invalid local proof to a legacy attestation fallback.

Open **Source & release** in Tools and download the asset manifest for the release.
The staging workflow attests the exact manifest in GitHub after it verifies the
served candidate. The public JSON lists SHA-256 digests for tool documents and
static app assets. To verify it from outside the Tools site, use the GitHub CLI
and replace `<release-commit>` with the full commit shown on the Source page.

```bash
gh attestation verify release-assets.json \
  --repo innosage-llc/innosage-tools \
  --signer-workflow innosage-llc/innosage-tools/.github/workflows/deploy-tools.yml \
  --source-digest <release-commit>
```

For an asset listed in the manifest, download the response from that release and
compute its SHA-256 using `shasum -a 256 <downloaded-file>`. Compare the output to
the digest for that path. For HTML compare the immutable Pages response. The build
record covers the exported app and its listed assets. Live hosting privacy needs a
browser check on the actual public host.

## Publish a verified GitHub release record

Production promotion verifies the retained asset manifest's GitHub Actions
attestation before upload. After the immutable Pages URL and canonical site
pass verification, the adapter compares both served release records with the
retained files and publishes their GitHub Release. The annotated
`deploy/production/main/v<VERSION>` tag must resolve to the full deployed
commit. The release includes `release.json`, `release-assets.json`, and a link
to the attestation. The adapter verifies both asset digests on GitHub before
publishing and checks public visibility afterwards.

To exercise publication against an already verified staging candidate, use its
retained `.deploy/` directory. This publishes a prerelease against the existing
staging tag and leaves GitHub's latest production Release selected.

```bash
npm run release:staging:publish -- <staging-candidate-directory>
```

In a signed-out browser, open that deployment's **Source & release** page and
choose **Check GitHub release**. Follow the resulting link and verify the
commit. The attestation is independently verifiable with the command above.

## Hosted privacy check

Tools staging uses `tools-staging.innosage.co` with a proxied CNAME to
`staging.innosage-tools.pages.dev` on the existing Pages project. The
`tools_privacy_staging` Configuration Rule matches that exact hostname and sets
`disable_rum: true` and `disable_zaraz: true`. The entire hostname serves Tools,
including the unprefixed Pages aliases. The custom staging hostname is noindex.
The automatic analytics site is the `innosage.co` zone. The Pages project and
its `pages.dev` aliases have no separate automatic Web Analytics site.

After a staging deploy, verify the hostname's release manifest matches the
immutable preview bytes, and run:

```bash
node scripts/verify-tools-privacy.mjs https://tools-staging.innosage.co
```

For a separately authorized production rollout, add one Configuration Rule in
the zone's `http_config_settings` phase with the same settings and the
expression below. Preserve other rules. The `www` route currently redirects
to the canonical host. Recheck redirects, delivered HTML, browser loads,
navigation from the company site, local tool use and page exit on the actual
canonical host before making a hosted analytics claim.

```text
(http.host eq "innosage.co" and (http.request.uri.path eq "/tools" or
starts_with(http.request.uri.path, "/tools/")))
```

Record the effective rule version and an unrelated company route as a control.
Rollback the analytics change by disabling the single new rule and verifying the
prior behavior. Ordinary CDN delivery, operational logs and abuse controls can
still process request metadata such as IP addresses, URLs and user agents. Keep
security settings intact and record the observed metadata and retention limits
with the verification result.

## Staging acceptance versus recorder acceptance

HTTP/resource/manifest verification proves deployment wiring, not recording
correctness. For Epic #47 / child #48, use non-private synthetic audio, record
browser/OS version and prove audio-only record → Stop → save → reopen, correct
container/codec/duration and forward/backward seek for direct disk and fallback.
Do not claim #48 is complete from deployment tests. Keep Epic #47 open until its
Founder acceptance and separately authorized release are complete.

## Promote the accepted legacy artifact

For an explicitly authorized legacy receipt (including already attested staging candidates), the existing operator path remains unchanged. The local signed lane above is separate and does not alter or relabel those artifacts.

After Founder staging acceptance and separate production approval, use a clean
checkout of the accepted full SHA with its retained `.deploy/` candidate:

```bash
npm run deploy:production
```

The command does NOT select latest main, bump version or rebuild. It requires a
verified staging receipt matching current source/version/config and the retained
artifact hash. Missing/changed artifacts or source/config drift are rejected:
restore the accepted export or stage and accept the changed candidate under Hub's
delivery contract. Never just relabel latest main as the accepted candidate.

Before upload, the live previous production ID is captured in
`.deploy/rollback-before-latest.json`. After publishing the same export to main,
verify both the immutable Pages URL and canonical `https://innosage.co` routes.
Have an authenticated GitHub CLI with release write access and Git credentials
that can push the deployment tag. If Pages verifies and GitHub publication
fails, the per-commit production receipt records the pending publication.
Keep the accepted artifact and receipt, then retry publication by full source
SHA. This rechecks the active deployment and exact attested artifact.

```bash
npm run release:production:resume -- <full-source-sha>
```

A verification failure can leave a candidate on Pages. Check the provider
deployment and canonical site before retrying.

## Rollback

Keep the previous successful production deployment ID, version/source receipt
where available and canonical smoke evidence. Pages can restore a successful
production deployment; preview deployments are NOT production rollback targets.
Do not attempt to promote a preview using the rollback API.

Under the applicable production/rollback authorization, select that exact previous
production deployment in Cloudflare Pages → Deployments → Rollback. The equivalent
API is `POST /accounts/<ACCOUNT_ID>/pages/projects/innosage-tools/deployments/<PREVIOUS_PRODUCTION_ID>/rollback`
using privately injected operator credentials, never tokens in arguments/logs.
Do not delete deployments or change DNS/proxy to roll back.

Verify restored canonical `/tools/recorder`, its prefixed JS/CSS assets and known
version/receipt. Legacy rollback targets may lack `release.json`; use their saved
provider deployment identity plus canonical/browser smoke, and explicitly record
that limitation. A mocked test of rollback capture does not prove a live rollback;
no production rollback is part of staging delivery.
