# AI Activity

Keep code, documentation and UI in English. `CLAUDE.md` points here.
Read the linked reference for the area you change and update it alongside
the implementation. Paths in the reference are relative to the repository root.

## 1. Product

AI Activity is a public dashboard of measured AI coding tool usage across
accounts and devices. Show missing data as unavailable. Never infer usage,
quotas or context. Keep token counts separate from site analytics.

- [Dashboard and pages](docs/dashboard-layout.md) covers the layout, keyboard,
  touch and pointer interactions. Visitors see public profiles read-only.
  Hidden panels trigger no tool-specific reads. Render live and demo data
  through the same `DashboardVM`.
- Keep the deterministic fictional profile at `/demo` with “Demonstration data”
  and “ · Demo” in the title. Never substitute it for real measurements.
  The owner's layout editor uses inert cards labeled “Sample data”.
- Keep the dark palette, Geist and Geist Mono for IDs and model names.
  Keep the trademark notices in README and the footer in sync.
- [Site analytics](docs/analytics.md) are first-party and admin-only.
  Preserve daily caps, retention and unlinkable daily visitor rows. Keep
  keys for hashing addresses in memory only. Update the footer and README
  whenever collection changes.

## 2. Development

Use Node 24 or newer. Keep TypeScript erasable and relative imports explicit
with `.ts`. See [local setup](docs/setup.md) for GitHub OAuth and first login.
Never commit secrets or put device keys in URLs.

```bash
npm install
npm run typecheck
npm run build
npm test
```

Build first because tests serve `web/dist`. Run `npm run test:browser` with
Chromium for browser changes. See [CI, tests and benchmarks](docs/ci-and-tests.md)
for coverage and platform requirements. Pin actions by SHA with a version
comment. Review install scripts before changing `allowScripts`.

### Deploy (Docker + Caddy)

Follow the [deployment runbook](docs/deploy.md). Mount the data directory,
keep the proxy network private and preserve application security headers.

### Continuous deployment (GHCR + SSH)

Only deploy tested main commits. Keep forced commands and deployment scripts
root-owned outside the checkout. See [deployment and rollback](docs/deploy.md).

### Pull request previews

Follow the [preview runbook](docs/previews.md). Preserve the fork approval
gate, separate domain, storage limits and network isolation. Never run
untrusted code with secrets or add another `pull_request_target` workflow.

### Issues and pull requests

- Every issue is labeled: a type (`bug`, `enhancement`, `question`), at
  least one area (`ui`, `server`, `collectors`, `infra`, `security`,
  `documentation`, `accessibility`), and `needs decision` while a choice
  is open. The forms in `.github/ISSUE_TEMPLATE/` (blank issues are off)
  add the type, and ask for the areas: people who cannot label (not
  maintainers) pick them there, a maintainer then adds them as labels.
  From the CLI:
  `gh issue create --label enhancement --label ui`.
- Every pull request closes an issue: open the issue first, then put
  `Closes #<issue>` in the description (`.github/pull_request_template.md`).
  Give the PR the issue's labels and assign it to its author:
  `gh pr create --assignee @me --label enhancement --label ui`.
- Dependabot (`.github/dependabot.yml`, weekly) and the collector smoke's
  pin update (§2, CI) are the exceptions: their pull requests close no
  issue. They get `enhancement` and `infra` and are
  assigned to the owner: npm minor and patch updates in one, each major
  apart, the actions together (pinned SHAs and their comments), and the
  Docker base image's digest. Majors of `typescript` (svelte-check) and of
  the Node image (a deliberate move) are ignored. Merge one once CI passes
  and its changelog is read.

### Worktrees

Every change is made in its own git worktree, on its own branch. The main
checkout stays on a clean `main` and is never edited directly:

```bash
git fetch origin
git worktree add ../AI-Activity-<branch> -b <branch> origin/main
cd ../AI-Activity-<branch> && npm install   # node_modules is per worktree
cp ../AI-Activity/.env .                     # if the task needs it
```

Once the work is done (PR merged or abandoned), clean up:

```bash
cd ../AI-Activity
git worktree remove ../AI-Activity-<branch>  # refuses if changes are left
git branch -d <branch>                       # -D if the PR was squash-merged
git worktree prune
```

- Stop what runs from the worktree first (`npm run dev`, tunnels, test
  servers), and never leave a stale worktree or branch behind.
- `data/` is per worktree: a fresh one starts with an empty database.

## 3. Architecture

See the [source map and auth flow](docs/architecture.md) and
[collector internals](docs/collectors.md). Derive tool and quota lists from
`TOOLS` and `QUOTA_TOOLS`. Keep collector progress scoped to its destination.
Preserve existing hooks and settings during installation. Keep the README,
installer output and collector behavior aligned.

- Collectors are versioned (issue #125): each script has a `VERSION`,
  mirrored in `COLLECTOR_VERSIONS` (`shared/collectors.ts`), and sends
  `collector: {name, version}` in every payload. Bump both on **every**
  change to a collector's files (OpenCode: `opencode.py` or its plugin),
  even a compatible one: that is what flags old copies.
  `test/collector-versions.test.js` records each collector's file hash and
  fails when one changed without a new version. An outdated collector
  writes the server's hint to stderr and
  `~/.cache/ai-activity/update-available-<tool>`; Settings → Devices shows
  it. Updates stay manual (the install command again): the server never
  ships code to run.
- Never transmit prompts, transcripts, or provider keys — metrics only.

## 4. Data model

Read [schema, migrations and backups](docs/migrations.md) before changing
storage. Append migrations to `MIGRATIONS`. Never reorder or edit shipped
steps. Back up before upgrading and test upgrades from old databases.

### Backups

Use `npm run backup` for live databases. Never copy a live SQLite file.
Keep backups private and stop writers before restoring.

### API-equivalent value

Follow the [pricing rules](docs/pricing.md). Only show estimates based on
measured tokens and published rates. Never infer rates from similar models
or describe estimates as spend. Show coverage for partial pricing and an
em dash when nothing is priced. Keep token categories disjoint.

## 5. Ingestion API

Check the [payload contracts and per-tool mappings](docs/ingestion.md).
Authenticate by device key, scope deduplication to the account and tool,
and honor deletion cutoffs on replay. Never upload prompts, responses,
titles, file paths or credentials as usage data.

## 6. Viewer and device APIs

Follow the [route and security contracts](docs/api.md). Scope private reads
and writes to the authenticated user. Keep GitHub numeric IDs as identity.
Preserve origin checks, session expiry, rate limits and cache isolation.
Require fresh authentication for destructive account actions.

## 7. Acceptance checks

Use the [acceptance checklist](docs/testing.md) for the affected flows.
Tests must use isolated data and keep real accounts and tool histories intact.

## 8. Testing with the user

For live review follow the [tunnel instructions](docs/testing.md) or use
the approved PR preview for GitHub sign-in. Use a separate development OAuth
app, share the test URL and keep it available during the session.

## 9. Roadmap (later, not now)

- Codex: account-level usage from the App Server (`account/usage/read`)
  if it ever reports something the rollouts do not.
- Cursor: measured CLI/cloud and subagent coverage when the hooks expose
  reliable counts; optional project hook installation. No usage guesses.
- OpenCode: billing mode per session (BYOK vs OpenCode's own), once it
  can be told apart without guessing; a quota only if a provider exposes
  one.
