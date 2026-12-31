# CI, tests and benchmarks

[Project guide](../AGENTS.md) · Section numbers refer to the guide.

CI (`.github/workflows/ci.yml`) runs typecheck, the web build and tests
(tests serve `web/dist`, so the build comes first) on
every PR and push to main, on x64 and ARM64 runners (`better-sqlite3` is
native), and the browser tests in their own `browser` job (x64 Chromium). It also builds the Docker image on both and smoke-tests it
(healthy, setup code, first account, device key, backup, clean stop), then
as a pull request preview (`deploy/compose.preview.yaml`: hardened, its
alias on the preview network), and
runs every collector test on Windows (`collectors (windows)`, through the
README's Windows commands) and macOS (`collectors (macos)`, through
`/install.sh` and the native hooks). The path-filtered Collector CLI smoke
workflow also runs the real Claude Code, Codex, OpenCode (1 and 2) and Antigravity CLIs
on macOS, Linux and Windows against local model stubs: pinned npm CLIs on
pushes and pull requests (a manual run picks pinned or latest), the latest
releases every Monday (`schedule`, issue #248). Its `CLI versions` job
resolves the versions once for every platform; each platform's job runs one
step per tool (named after it, the others still run when one fails) and
writes a summary table of tool, installed version and result, with an error
annotation per failure. Claude Code's chat runs in a folder whose trust is
recorded beforehand under its resolved path (macOS's temporary folder is
behind a link); if the CLI still shows its folder trust dialog on macOS or
Windows, the test answers it and logs that it did. A failed scheduled run opens, or comments on, the
issue "Collector CLI smoke fails against the latest CLIs" (`bug`,
`collectors`) listing each failing platform and tool; only that `report` job
gets `issues: write` and `actions: read`. When such a run with the latest
CLIs (weekly, or by hand with `latest`) passes on every platform on main and
a version differs from the pins (`test/cli-versions.json`: outside
`.github/workflows`, which `GITHUB_TOKEN` may never change), its `update
pinned CLIs` job moves the pins to the versions it tested and opens (or updates) one pull request from
`cli-smoke/update-pins`, like Dependabot (`enhancement`, `infra`, assigned
to the owner). `GITHUB_TOKEN` starts no `pull_request` workflow, so the job
dispatches CI (`ci.yml` has `workflow_dispatch` for this) and the smoke on
the new pins on that branch: the required checks show on the PR. Only that
job gets `contents`, `pull-requests`, `issues` and `actions: write`. No
secret is used. A weekly Pricing drift workflow (`.github/workflows/pricing-drift.yml`,
`scripts/pricing-drift.ts`, `shared/pricing-drift.ts`) compares the verified
rates in effect in `shared/pricing.json` with LiteLLM's list (same provider and model
only, differences above $0.005 per million tokens, new models in the priced
lines) and opens or comments on one issue (`enhancement`, `infra`) with the
official pages to check; it never edits the file and fails without opening an
issue on a download, parse or validation error.
Every action is pinned by commit SHA, its version in a comment
(`uses: actions/checkout@<sha> # v7.0.1`): a moved tag cannot change the
action code that runs next to the deploy keys or `preview-fork.yml`'s
token. What the actions fetch at run time is not pinned (setup-node and
setup-python resolve `24` / `3.x`, setup-buildx the latest buildx and
BuildKit). Dependabot changes the SHA and the comment together; by hand,
do the same, never back to a tag.

Tests: `npm test` boots the real server on a temp DB and exercises the HTTP
API black-box (`test/api.test.js`), so they must stay green across refactors;
sign-ins go through a fake GitHub in the test process (`test/helpers.js`:
`githubUser`, `githubSignIn`, `login`, `register`), and the test server's
first account is GitHub "admin", made with the setup code;
`test/migrations.test.js` upgrades old databases through the
migrations; `test/rate-limit.test.js` covers the token buckets;
`test/backup.test.js` backs up during writes, prunes and
restores; `test/client.test.js` covers client addresses behind proxies;
`test/collector-versions.test.js` checks collector versions (constants,
file hashes, update hints in each collector);
`test/preview.test.js` covers deployment failures and storage/network gates;
`test/preview-smoke.sh` runs on isolated Linux CI runners with real Docker
(bounded ext4 fill, persistence, Caddy reachability and blocked private egress);
`test/confirm-delete.test.js` runs the Settings danger zone's flows
(`confirm-delete.svelte.ts`, delete activity and delete account: confirm,
cancel, success, failure);
`test/pricing.test.js` covers the API-equivalent rates and rules
(`shared/pricing.ts`, the priority file's validation, the LiteLLM
conversion and lookup);
`test/widgets.test.js` covers dashboard layouts (validation, owner-only
saves, NULL for the default), the local-hour and seven-day rank reads;
`test/series.test.js` covers pure helpers of the web
client; `test/dashboard.test.js` runs the client's state class
(`dashboard.svelte.ts`, compiled with `svelte/compiler`) against a fake
browser and fetch; `test/live.test.js` covers the API → view-model mapping;
`test/collector.test.js` runs `collectors/claude-code.py` through the
README's Claude Code hook and statusLine commands and
`test/codex-collector.test.js` runs `collectors/codex.py` through the
README's Codex Stop hook; `test/opencode-collector.test.js` runs
`collectors/opencode.py` through its plugin on a fake OpenCode database;
`test/antigravity-collector.test.js` runs `collectors/antigravity.py` on
synthetic Antigravity databases; `test/cursor-collector.test.js` covers
synthetic Cursor hooks, ingestion, retries, privacy and start-up imports; `test/install.test.js` runs `/install.sh`
(and, on Windows, `/install.ps1`) in a temporary home, and
`test/installed-collectors.test.js` runs each installed hook or plugin
end to end through the install command;
`test/analytics.test.js` and `test/visitor.test.js` cover site analytics (the
server's counts, the browser's visitor id); `test/preview-seed.test.js` the
preview-only sample data; `test/pricing-drift.test.js` the pricing drift check;
`test/setup-prompt.test.js` the AI setup prompt, `test/meter.test.js` the quota
meter levels and `test/cli-env.test.js` the environment the real CLI smoke
gives the tools and its handling of Claude Code's folder trust. Lists that must follow a source of truth are derived from it
(supported tools from `TOOLS`, tools with a quota view from `QUOTA_TOOLS`) and
`test/widgets.test.js` checks the panel options against them.
Benchmarks (issue #194): `node scripts/bench/codex.ts` (Linux, Python 3; about
ten minutes, `--quick` for a short run, `--only <scenarios>`, `--reps`,
`--json`, `--collector <file>` to compare another copy of the script) measures
`collectors/codex.py` in a temporary HOME and CODEX_HOME made of synthetic
rollouts, against a throwaway real server behind a counting proxy that also
plays slow, refusing and unresponsive servers: hook latency (README's `setsid`
command and `--hook`) apart from the detached worker, CPU time, peak RSS,
bytes read and written and requests, for first imports of 100 to 50,000
responses and one 176 MiB rollout, steady state, many rollouts, failing
servers, the time limit, concurrent hooks and a run waiting for a lock, and
checks that every response is stored once with the generated token counts.
It never touches the real home. Windows and macOS are not measured. Not part of
`npm test`; its results are in the pull request that added it.
Collector overhead (issue #244): `node scripts/bench/antigravity.ts` measures
`collectors/antigravity.py` on synthetic data in a throwaway home with a real
throwaway server (hook latency apart from the detached worker, CPU time, peak
memory, bytes read and written, requests, first import against steady state,
bursts of hooks, slow, refusing and stuck servers, busy databases, a stubbed
`agy`) and prints markdown tables (median and max of several runs). Linux
only; not part of `npm test` or CI. Its header lists the budgets.
Browser tests: `npm run test:browser` (after `npm run build`) runs
`test/browser/*.test.js` in a real Chromium through Playwright (the
`playwright` library under `node --test`, no other runner), against a test
server holding fictional usage (`test/browser/fixture.js`): at 320, 390
and 768 px, the OpenCode card's models stay whole inside the card, and the
API-value tooltips and stat popovers open by keyboard, hover and tap,
inside the viewport, close on Escape and stay open through a swipe. Not
part of `npm test`: they need a browser (`npx playwright install chromium`,
`npx playwright install --with-deps chromium` on a bare Linux, as CI does;
or set `CHROMIUM_PATH` to a local Chromium, e.g. `nix-shell -p chromium` on
NixOS). CI runs them in the `browser` job.
Overhead benchmark (issue #241, Linux only, not part of `npm test`):
`node scripts/bench/claude-code.ts` runs the real Claude Code collector's
hooks and status line against a throwaway server (through a proxy that
counts requests and can refuse, slow down or hang) on synthetic
`~/.claude/projects` of several sizes, with `scripts/bench/process-meter.py`
measuring each process, detached workers included (CPU time and peak RSS
from `wait4`, I/O counters, process overlap) and prints median (max)
tables. Compare CPU and RSS, not wall clock: other jobs share the machine.
`--reps`, `--sizes`, `--only` pick what runs, `--json` saves the figures,
`COLLECTOR_SCRIPT=<file>` measures another copy (an earlier version); the
default run takes ~15 minutes and ~1 GB of free disk (`BENCH_DIR`). Windows
and macOS are not covered (the meter uses `/proc` and a child subreaper).
Types: `npm run typecheck` (tsc for server, svelte-check for web). The
server is checked by TypeScript 7 (the native compiler, installed as the
`typescript-7` alias); `typescript` stays on 6 for `svelte-check`, which
needs the TypeScript API that 7 does not ship yet. Node >= 24 runs the TypeScript server directly
(type stripping, no build step), so only erasable TS syntax is allowed (no
`enum`, no parameter properties) and relative imports keep their `.ts`
extension.
