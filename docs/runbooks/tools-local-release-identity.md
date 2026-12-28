# Local Tools release identity (implementation and activation boundary)

Ordinary `npm run dev`, local checks, and the release build do not need the
Founder's Infisical session. This runbook covers the **separately authorized**
release operation only. It does not provision an identity, read an existing
Keychain, change permissions, install a host service, or deploy anything. The
service-side implementation is tested with synthetic credentials and fake
HTTP/provider operations; real unattended key retrieval, cloud authorization,
publication, and OS isolation are activation gates, not verified outcomes.

## Why a broker, not a general-purpose CLI?

The legacy wrapper invokes `infisical run` from a development checkout. It
requires the operator's personal CLI authentication and injects the selected
context into that subprocess. A machine identity alone is not a security
boundary: a shell that can read the bootstrap or select arbitrary commands can
also read the resulting credentials. The agent therefore never receives either
Infisical or Cloudflare token, an unfiltered secrets export, or a command runner
that accepts caller-controlled strings.

`createLocalReleaseAuthenticator` in `scripts/local-release-auth.mjs` is a
**service library**, not an agent-facing CLI. The approved owner installs a
reviewed revision in a separately controlled execution context. The only caller
payload is `{operation, sourceRevision}`. The revision is the full lowercase
40-character Git object ID. The allowed operations depend on the service's
independently installed profile:

- staging profile: `staging` only;
- production profile: `production` or `resume-production` only.

Unknown fields (including command, environment, paths, URL, account, or project
ID), malformed revisions, wrong profiles, approval failures, busy operations,
identity errors, and expired tokens fail closed. The service's fixed adapter is
responsible for precisely verifying the retained artifact and signed evidence,
including separate Founder approval for production, checking the protected
ledger and consuming the approval only at the provider mutation boundary.
`resume-production` is an evidence-verified publication reconciliation action,
not permission to deploy again. A caller only receives a fixed success result
or an action-class failure; the protected receipt/status path contains sanitized
operation evidence. Do not run a second upload if the first operation may have
reached the provider.

## One-time setup, only after approval

1. Confirm the existing Infisical instance, plan/identity count and available
   role restrictions. No plan upgrade or extra cost is implied. Use a dedicated
   machine identity with Universal Auth, and separate staging/production
   identities and secret scopes. Grant only read for the exact two required
   Cloudflare values in the dedicated Tools deployment scope. If current
   project-level permission cannot isolate that scope, use a narrowly isolated
   project rather than grant access to unrelated secrets (or stop for approval).
   Use short-lived access tokens with TTL/max TTL at most 1 hour, and enough
   validity for the two reads. Do not use broad personal/API tokens, wildcard
   owner rights, permission to edit secrets, or root/administrator grants.
2. The Cloudflare credential(s) must be separately verified to permit only the
   existing account's required Pages deployment/readback, without unrelated
   account/zone/DNS/analytics/security permissions. Pin the exact approved
   account ID and `innosage-tools` project. Confirm provider capabilities: if
   Cloudflare grants broader Pages rights than a single branch/project, the
   broker's fixed adapter and isolation are essential; do not claim the token's
   provider authorization itself is project/branch restricted unless verified.
3. Establish an independent unprivileged OS release service identity with a
   protected approved Keychain item or equivalent existing host credential
   service. ACL access is restricted to that dedicated service, with immutable
   code, configuration, trusted public keys, signing/approval material, logs,
   and receipt/nonce ledger outside agent-writable checkouts. Do not create the
   item under a shell identity the agent controls. File mode 0600 alone does not
   isolate processes of the same OS user. Do not put credentials into a command
   argument, shell history, environment startup files, source, GitHub, receipt,
   clipboard export, workflow log or chat. Do not create an interactive login
   dependency or claim the owner's existing Keychain is already set up.
4. The host operator independently authorizes bootstrap storage via an
   approved secret-entry method. Verify service-only read, agent denial,
   unattended restart and reboot access under the actual login/session policy,
   and protected execution path ownership. Keep a documented recovery and
   revoke/rotation procedure for the bootstrap and underlying Cloudflare
   credential; a fresh Infisical token per release does not extend either one's
   independent lifetime. Monitor their expiration without displaying values,
   alert in advance, and fail closed if unknown/expired/revoked. No live
   credential read or mutation is needed to validate this repository code.
5. Install service-owned static configuration with exact HTTPS Infisical origin
   (no path/credentials/query/redirect), project UUID, pinned secret folder,
   Universal Auth client UUID, `environment` (`staging` or `prod`), and the
   expected Cloudflare account ID. These identifiers are not the client secret;
   keep this configuration outside the caller-controlled repo/request.
   Bind `readBootstrap` to the protected service's secured retrieval function.
   The library sends only a dedicated Universal Auth login POST, then reads
   the two named secrets through the exact HTTPS v4 secret GET endpoint, with
   the pinned project/environment/path, shared direct-secret scope, imports and
   reference expansion disabled. No list/export, token logging or cross-origin
   redirect. It checks response name/scope/account/token shape and lifetime.
   A rejection, transport error, HTTP 401/403, wrong account or malformed
   response stops without retry or cached-token fallback. The next separately
   authorized operation gets a fresh token; monitor the failure rather than
   repeatedly request credentials. Confirm the existing instance supports these
   API operations and strict response fields in a read-only activation rehearsal.
6. Use the composed `createLocalReleaseService` factory in `scripts/deploy-local-service.mjs`
   with its independently reviewed release policy and fixed service-owned adapter; never accept callbacks
   from callers. Validate the exact candidate and GO, lock the operation,
   recheck the current main/tree and sealed source/config/artifact/manifest
   evidence, and use the same protected root throughout. Staging builds and
   tests run before credential issuance, without production or staging secrets;
   only the sealed artifact may enter the privileged staging upload. Production
   reuses the accepted staging bytes without rebuild. Resume re-verifies the
   actual active deployment and the previously consumed approval/receipt; it
   never uploads. All tool executables, helpers, dependencies, git remote,
   configuration and the entire checkout are immutable to the agent while
   credentials are available; use a clean service-owned runtime environment and
   fixed argv without a shell, user-provided scripts, hooks, plugin loading,
   proxies or arbitrary environment overrides. Do not inherit a user shell's
   `PATH`, node options, git config or debug/tracing environment. Restrict
   provider network access to approved destinations. Do not pass the bootstrap
   or Infisical token to the adapter. Only the two approved Cloudflare names
   are provided for its scoped operation, not installed in the process
   environment or returned to the agent. Untrusted child output and exception
   strings must never be logged or forwarded; retain only scoped sanitized
   evidence. Drop references on completion; JavaScript strings cannot promise
   physical memory zeroization. Restrict memory/process access and crash dumps.
7. Rehearse against a non-deploying authorized preflight: prove denied reads,
   wrong scope/identity, no extra secret access, expiration, restart behavior,
   cross-process serialization, signed evidence checks, provider target
   consistency, approval replay prevention, cancellation/reconciliation, and
   redaction. Verify the known-good deployment is unchanged. Only after a
   separately authorized exact candidate, safe live preflight and review may
   the real operation be performed. No GH Actions minutes are required by the
   local path. Preserve the legacy accepted artifact verification path where
   explicitly authorized; don't convert missing/bad local evidence to a legacy
   signature bypass.

The service must also have separately scoped GitHub tag/release-write and source
read access for the existing release records. A personal `gh` login is not a
proven unattended publishing identity. Reuse an already approved narrowly scoped
service credential only after verifying actual permissions, expiry and isolation;
otherwise stop for one-time approval. Do not broaden the existing GitLab CI App's
content/PR-read, check-write identity or grant a generic agent write token. GitHub
repository/API release operations are not Actions minutes. The host installation
must supply `verifyHostIsolation` with actual independent ACL/IPC/process checks,
not a constant true flag; synthetic fixtures use an explicit test stub only.

## Offline contract check

```sh
npm run test:deploy
```

The fixtures use synthetic values and an injected mock fetcher/callback. This
is evidence for request filtering, exact profile/scope, expiry, failure and
redaction behavior, not proof of a real Infisical login, Keychain ACL, protected
runner, provider grant or production promotion.

Reference: [Infisical Universal Auth](https://infisical.com/docs/documentation/platform/identities/universal-auth),
[secret read options](https://infisical.com/docs/sdks/languages/node/secrets/get-secret),
[Infisical API reference](https://infisical.com/docs/api-reference/overview/introduction).
