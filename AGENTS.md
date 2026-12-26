# InnoSage Tools

These instructions apply to agent changes in this repository only. Leave
other repositories and human-authored PRs to their owners.

Start with the issue and the [tool inventory](README.md). Trace the affected
route in `app/`, its components and any corresponding Worker or extension.
Use adjacent tests and [the gate](scripts/gatekeeper.sh) to find a focused
regression. For example, check SideSend short links with
`node --test scripts/sidesend-short-room.test.mjs`.

## From a clean checkout to a PR

1. Use an isolated checkout with no unrelated changes.
   `./scripts/autonomous-ops.sh start <branch>` checks out and pulls `main`
   before creating the branch. Never commit or push directly to `main`.
2. Use `npm ci` with `package-lock.json` for CI and development. Reserve
   `npm install` for intentional dependency updates. Keep installs local and
   unprivileged. Never use sudo or install global dependencies as root or
   admin. Leave the legacy pnpm lockfile alone.
3. Run focused checks first. Every task must pass `./scripts/gatekeeper.sh`,
   including lint and build. Follow the script for the full suite. Fix
   in-scope failures and rerun. Report a real blocker with the failed
   check and remaining work.
4. Inspect `git status --short` and the diff before
   `./scripts/autonomous-ops.sh submit "<type>: <summary>" "<body>"`.
   It runs the gate, stages **all** changes, commits, pushes and opens a PR.
   Keep one logical change per Conventional Commit and an individual PR for each.
5. Own the PR through review. Once CI is green, the head and base are current,
   and no review changes remain, use `./scripts/auto-merge-ci.sh` within merge
   authority. It can sync and push the branch and squash-merges on success.
   Recheck changed heads. Do not push or merge by hand.

## Safety and releases

- Keep data private. Never expose secrets, recordings or personal context.
  Use synthetic fixtures. Do not access personal memory, messages or accounts
  for routine repository work. Obtain approval before destructive, uncertain
  or external actions outside the grant, including posts and messages.
  Prefer recoverable cleanup. Never bypass host or account isolation.
- When delegating to subagents, maintain `ACTIVE_TASKS.md` and check session
  evidence before reporting status. Preserve unrelated work.
- Read [the deployment runbook](docs/runbooks/tools-deployment.md) before
  deploying. A main merge runs checks. Use `npm run deploy:staging` or
  `npm run deploy:production` only for the authorized environment. Production
  requires Founder acceptance of the exact staging candidate and separate
  production authorization. Keep receipts and artifacts under ignored
  `.deploy/`, without credentials or recordings.
