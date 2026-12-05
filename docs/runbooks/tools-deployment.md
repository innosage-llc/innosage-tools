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

## Local staging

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

## CI staging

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

The production deployment creates the annotated `deploy/production/main/v<VERSION>`
Git tag after canonical verification. Publish a GitHub Release only for an
authorized, verified production build. For staging review use a prerelease,
with the exact staging tag from the receipt. For either release, use the matching
retained `release.json` and `release-assets.json` as downloadable assets, and
include the version, full source commit, both SHA-256 values from the manifest,
deployment manifest URL, and signed build record in the notes.

1. Read back `/tools/release.json` and `/tools/release-assets.json` from the
   canonical production origin or the immutable preview, as applicable. Compare
   the version, commit, build SHA-256 and asset manifest SHA-256 to the accepted
   receipt. Compare the downloaded files byte for byte with the retained export
   and verify the asset manifest attestation using the command above.
2. Resolve the remote annotated tag to its target commit with
   `git ls-remote --tags origin "refs/tags/${tag}^{}"`. Require the full SHA to
   match the deployment's `sourceRevision`. A tag object ID and an artifact
   SHA-256 identify different objects.
3. Create a draft against the existing tag with `gh release create "$tag"
   --verify-tag --draft --notes-file "$notes" "$artifact/release.json"
   "$artifact/release-assets.json"`. For staging, also set `--prerelease`.
   Verify the draft's asset digests, then publish it. Leave the repository's
   latest release selection alone when publishing a prerelease.
4. In a signed-out browser, open **Source & release** and choose **Check GitHub
   release**. The page checks that GitHub's annotated tag targets the displayed
   source commit and compares the release records to the served files. Confirm
   that the resulting link opens the intended release. Use the independent
   attestation check above to verify the signature and covered asset bytes.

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

## Promote the accepted artifact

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
The receipt and success tag are written only after verification. Tag-push failure
is not deployment failure/rollback: inspect provider state and retry the same
candidate safely. A failed verification may leave a deployed candidate; never
report success or blindly retry a changed build.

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
