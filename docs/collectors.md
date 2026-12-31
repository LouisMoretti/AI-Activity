# Collector internals and installation

[Project guide](../AGENTS.md) · Section numbers refer to the guide.

- The Claude Code collector (`collectors/claude-code.py`, copied to
  `~/.claude/ai-activity-claude-code.py`; exercised by
  `test/collector.test.js`) has two entry points. `--hook`, run by the
  `UserPromptSubmit`, `PostToolUse`, `Stop`, `StopFailure` (a turn ended
  by an API error, e.g. a rate limit) and `SessionEnd` hooks, sends the
  tokens (an interrupted turn fires none: the next prompt or exit does): it reads what was added to every local transcript since the
  last accepted upload (byte offsets in `~/.cache/ai-activity/offsets.json`;
  the first run imports all history) and posts one entry per Anthropic
  message id, one run at a time with at most one waiting
  (`waiter.lock`, like Codex). Without arguments, as the statusLine
  command, it posts the quotas and context fill, which Claude Code gives
  only to the status line, and never reads the transcripts. So tokens are
  counted in headless runs (`claude -p`) and next to a status line of the
  user's own. Both answer at once and run the script again detached
  (`--worker`; `--worker --status` handed the status line's JSON), so
  Claude Code cancelling them does not kill the upload. It replaced a
  `setsid -f python3 -c` one-liner and kept its offsets file and lock.
  Claude Code waits for that launcher, so it imports only `os`, `subprocess`
  and `sys` before it exits (`launch_worker`, above every other import), and
  the worker imports `urllib.request` (http, ssl, email: ~40 ms) only when
  it posts. Budgets, from `scripts/bench/claude-code.ts` on a 3.2 GHz
  desktop with Python 3.13 (issue #241; other machines and Windows/macOS
  not measured): hook or status line command ≤ 100 ms median, ≤ 150 ms
  worst, ≤ 100 CPU-ms, ≤ 25 MB (measured 65-73 ms, 16 MB); a run with
  nothing new ≤ 0.2 CPU-s up to 500 transcript files (≤ 0.6 s at 5,000;
  the offsets file is written only when something moved), no request, ≤ 30 MB (0.09-0.12
  s, 20 MB); a few new messages ≤ 0.3 CPU-s and one request (0.17-0.21 s);
  first import ≤ 0.15 CPU-s + 0.25 ms per message id + 8 ms per MB of
  transcripts, one request per 400 ids (10,000 ids in 527 MB: 5 s, 25
  requests; 100,000 ids: 25 s of CPU in 91 s, bound by the server); peak
  RSS ≤ 30 MB + 2 KB per id, whatever the size of a transcript (46 MB at
  10,000 ids, 108 MB at 100,000; one 211 MB transcript: 39 MB). Files are
  read line by line and only the best entry per message id is kept,
  marshalled, until the last batch (issue #343). Follow-up: a worker per
  unchanged status line refresh (#344).
  After a failed upload the worker stops before it reads the transcripts
  (issue #341): `claude-code-retry.json`, per target like the offsets, holds
  `{failures, at, delay, offsets}`. The delay is 30 s, doubled per
  consecutive failure up to 15 min, or a longer `Retry-After` (at most a
  day). `deferred()` ignores an entry that is malformed, dated in the
  future (a clock moved back) or whose `offsets.json` existed then and is
  gone (a replay). A held back `--worker` run by hand exits 1 with a
  message, like Antigravity's. Only the token run's uploads (batches,
  contexts, queued statuses) wait and count: the status line's worker
  reads no transcript and keeps retrying at each refresh.
  Progress (issue #342): a run reads every changed file first, so the best
  entry of a message id wins across files, and sends the ids in the order
  they were first seen. `marks` says which file offsets hold once the first
  N ids are accepted (at each file's end, and at the line that starts a
  batch), and `offsets.json` is written after each accepted batch. An id's
  later entries past such a mark are read and sent again after a cut; the
  server's update rule makes that a replay. A session's context is
  reapplied with its last batch, before that batch's offsets are saved.
- Every collector keeps its progress (`offsets.json`, `codex.json`,
  `opencode.json`, `antigravity.json`; Cursor uses `cursor.db`) per target:
  JSON `{"targets": {"<fp>": {…}}}`, or Cursor's `targets` table.
  `fp` = the first 16 hex digits of SHA-256 of the normalized
  server URL (scheme and host lowercased, default port and trailing `/`
  dropped), `\n`, the
  device key (`target()` in each script; `collectorTarget` in
  `test/helpers.js`). Never the key or a prefix of it: these files are not
  secret. A new server or key starts empty, so its next run resends the
  whole local history (dedup makes that safe); the 8 most recently used
  targets are kept, so switching back resumes. The shape from before
  targets is dropped (one full resend), except Antigravity's
  `{"scope": sha256(url + "\n" + key), …}`, carried over when it is the
  current target's. Issue #127. Claude Code's and Codex's target state
  also holds `"fields": FIELDS`: bump `FIELDS` when messages carry new
  fields, and progress saved before is dropped (one full resend), so the
  server fills the new fields in on rows it has (§5).
- README.md's "How the collector scripts work" (just before "Collector CI")
  says what the five scripts share and, per script, where it is copied,
  what runs it, what it reads, its progress and lock files, and its flags.
  Keep it in step with this section and §5.
- The collectors run on Windows too: locks are `msvcrt.locking` on the
  lock file's first byte there (`fcntl.flock` elsewhere), the 15-minute
  limit (every collector but Antigravity, which has none) a timer instead
  of `SIGALRM`, and detached runs leave the console,
  the process group and, when allowed, the parent job. Hook commands on
   Windows are `& python "<script>" --hook` for Codex in PowerShell
   (`&` is required before a quoted executable path), quoteless 8.3 short
   paths (`<short-python> <short-script> --hook`) for Antigravity (agy's
   hook runner splits the command naively on spaces and keeps the quotes,
    so a quoted path never resolves). Claude Code hooks use direct
    `command`/`args` on Windows, independent of PowerShell, cmd or Git Bash;
    its statusLine and Cursor's hook explicitly run a `.ps1` wrapper
    (`powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass
    -File "<wrapper>"`) that calls the installing interpreter. The
    installer writes the installing interpreter's absolute path in
    every Windows command; the README's manual ones name `python`.
    Claude's `status.json` retains pending observations per target/session
    and the last context for 100 sessions. A short `status-state.lock`
    protects it; `status-<target>.lock` serializes each target's uploads.
    Busy refreshes coalesce instead of dropping the final observation;
    hook uploads reapply stored context after inserting session usage.
- The Codex collector (`collectors/codex.py`, copied to
  `~/.codex/ai-activity-codex.py`, run detached by `UserPromptSubmit`,
  `PostToolUse`, `Stop` and `SessionEnd` hooks in `~/.codex/hooks.json`) works the same way on
  macOS through `--hook` even if a third-party `setsid` is installed, while
  Linux uses `setsid -f` (the installer picks `--hook` where `setsid` is
  missing) and Windows uses PowerShell's `&` with `--hook`. It reads
  the rollouts under `~/.codex/sessions` and `archived_sessions` (`CODEX_HOME`
  replaces `~/.codex`; each in pieces of 8 MiB of whole lines, so memory does
  not follow a session's length; offsets in `~/.cache/ai-activity/codex.json`, saved
  as files are accepted (at most every 10 seconds) and when a run ends,
  even cut short by an error or the 15-minute limit; locks `codex.lock` and
  `codex-waiter.lock`). `Uploads` coalesces rollouts into requests (`BATCH`
  400 responses, `ROLLOUTS` 100 rollouts, `BODY_LIMIT` 240 KiB, below the
  server's 256 KB) and moves a rollout's offset only once the request with its
  last response was accepted; each request carries the context and limits of
  every rollout it holds a part of (`snapshots`, §5). `Backoff` holds uploads
  after a failed one, checked once `codex.lock` is held and before the offsets
  or any rollout are read: 30 s, doubled by each failure in a row up to
  15 minutes, or a longer valid `Retry-After` (at most a day), per target in
  `codex-retry.json`, cleared by a success. An invalid entry, or a failure
  dated in the future (the clock moved back), holds nothing up. A run that has
  to wait says so on stderr and exits 1, like Antigravity's: on Linux the hook
  runs the script without a flag, so it cannot be told from a run by hand. `Stop` does not fire on rate-limit
  stops (upstream Codex bug), so `UserPromptSubmit` is the backstop that
  posts the exhausted quota's final snapshot on the next prompt. `SessionEnd`
  flushes remaining rollout lines when the main session closes (possibly
  after 30 minutes idle), with Codex's three-second hook limit. Standalone
  `rate_limits` lines (a limit snapshot without token counts, e.g. from a
  failed turn) are recorded too. `PostToolUse` sends a long turn's usage
  while it runs; since it fires often, at most one run waits behind the
  active one (`codex-waiter.lock`) and any other exits at once. Every Codex front end writes those
  files (CLI, `codex exec`, IDE extension, desktop app), so desktop tasks
  are counted without subscribing to its App Server: a separate App Server
  only streams the threads it runs itself. `codex.py --hook` (macOS,
  Windows, no `setsid`) answers `{}` and starts itself detached, and exits 0
  even when that fails. Codex runs a new user hook only
  after it was trusted once (`/hooks`); until then the script can run by
  hand or from cron (idempotent).
- The OpenCode collector (`collectors/opencode.py`, copied to
  `~/.config/opencode/ai-activity-opencode.py`; `$XDG_CONFIG_HOME/opencode`
  when set, which the installer honors) reads OpenCode's SQLite
  database read-only (`~/.local/share/opencode/opencode.db`, or under
  `XDG_DATA_HOME`, or `OPENCODE_DB`), selecting
  numeric fields only (never the `part` table, titles or paths). OpenCode 1
  writes to `message` and `session`; OpenCode 2 uses the same file but writes
  to `session_message` and `session_v2`, where it also copied the version 1
  messages with their ids, counts and `time_updated`. The collector reads
  whichever pairs exist and skips in the second one what `message` has, so a
  migrated message is sent as before and once. Each has its own offset (`<database>` and
  `v2 <database>`): the first run after an update sends all that version 2
  wrote. Compactions with tokens are sent too (version 1 stored them as
  assistant messages). A fork's copies of its parent's messages (new ids,
  older than the fork's session) are skipped. Version 2 also adds usage that
  belongs to no message (titles, for example) to its session totals
  only: it is not sent. It sends
  assistant messages changed since the last accepted `time_updated`
  (`~/.cache/ai-activity/opencode.json`, per database, saved after each
  accepted batch; lock `opencode.lock`), so the database is the queue.
  A run starts at that very millisecond (`>=`: a message written in it
  later is not missed); the messages already accepted in it are kept too
  (`sent <database>` next to it: id → fingerprint of the entry sent, at
  most 1,000), and one that is unchanged is not sent again, so a run with
  nothing new makes no request and never loads the HTTP client (about 70 ms
  of CPU). The queries have no index to use (`time_updated` has none
  and the database is never altered): every run reads the whole `message`
  and `session_message` tables, so its cost grows with the history (budgets
  below, measured on a version 1 database).
  A failed post is therefore followed by a back-off (issue #331), noted next
  to the target's offsets as `"retry": {failures, failed_at, retry_at}`:
  30 s doubling to 15 minutes, or a longer `Retry-After` of at most a day.
  Runs check it with the lock held, before they open the database, and stop
  with a stderr line and exit 1 (like Antigravity's deferred uploads, for
  runs by hand too: deleting `opencode.json` is the way to force one). The
  first accepted batch removes it. It is ignored when it cannot be right: a
  failure in the future (the clock moved back), a wait of over a day, or
  values of another type. Only failed posts count, not an unreadable
  database. Nothing wakes up when it ends: the next trigger sends the backlog.
  The plugin (`collectors/opencode-plugin.js` →
  `~/.config/opencode/plugins/ai-activity.js`) runs it detached (with
  `python` on Windows, `python3` elsewhere) at OpenCode start and at the end
  of every turn: one run at a time, a trigger during a run schedules one
  more after it, and a spawn error is ignored. Its one default export serves
  both versions: OpenCode 1 calls `server()` and sends `session.idle`;
  OpenCode 2 refuses a plugin without a default `id` and `setup()`, declares
  `session.idle` but never sends it, so `setup()` subscribes to
  `session.execution.succeeded`, `.failed` and `.interrupted`. Version 2
  loads it once per open project: the instances share one state.
  Overhead (issue #245): `node scripts/bench/opencode.ts` (Linux only; its
  header lists what it measures) builds fake databases of OpenCode's schema
  and compares the collector run by run with another copy (`--ab`).
  Budgets, from measurements on a 12-thread i7-8700 with Python 3.13 and
  SQLite 3.51 (about 1.4 times the medians; judge a change by the A/B run,
  not by absolute figures on another machine). Plugin: a trigger costs the
  OpenCode process under 10 ms (Bun: about 1 ms; Node with 512 MB resident:
  about 20 ms), a trigger during a run under 0.1 ms, at most one live
  collector per OpenCode process and two runs per burst. Collector, CPU: a
  run with nothing new sends nothing and takes under 120 ms + 2 ms per
  1,000 messages in the database; one with something to send under 220 ms +
  2.5 ms per 1,000; a first import under 200 ms + 80 µs per message, with a
  peak RSS under 40 MB + 1.5 KB per message and about 320 bytes sent per
  message; a failed run costs about what its read costs and saves only its
  back-off, a run during the back-off under 120 ms whatever the history, and
  waiting runs use no CPU. Only the message tables are read (the part
  tables, however large, do not matter).
- The Cursor collector (`collectors/cursor.py`, copied to
  `~/.cursor/hooks/ai-activity-cursor.py`, run by the `afterAgentResponse`
  hook in `~/.cursor/hooks.json`; on Windows through
  `ai-activity-cursor.ps1`) has `--hook` (records the metrics in
  `~/.cache/ai-activity/cursor.db` within 5 seconds, prints `{}`, starts
  itself detached, always exits 0) and, without it, the foreground uploader
  (15-minute limit, exit 1 on failure; `--replay` resends the retained
  history to the current target). Locks: `cursor-waiter.lock` and
  `cursor.lock` (one uploader, one waiter) and `cursor-db-init.lock` (schema
  setup); the checkpoint advances after each accepted batch (§5).
  Overhead is measured by `node scripts/bench/cursor.ts` (issue #243: real
  hooks, workers and a throwaway real server in a temp HOME; CPU time, peak
  RSS and I/O taken inside each process, median and max of repeated runs;
  Linux only, Windows and macOS are not measured; not part of `npm test`).
  Budgets, set from a 3.2 GHz desktop CPU with 2x headroom, a yardstick for
  reviews and not enforced in CI (time varies by machine): a hook at most
  200 ms wall and 150 ms CPU and 40 MiB whatever the journal size (measured
  95 ms, 75 ms, 22 MiB, flat from 0 to 100,000 turns); a worker with nothing
  to upload at most 150 ms CPU (75 ms); an upload at most 0.2 ms CPU per turn
  and 64 MiB (0.085 ms, 31 MiB at 100,000 turns); the journal about 440 bytes
  per turn (42 MiB at 100,000, unbounded, see issue #336); 50 simultaneous hooks all
  stored, each under 2.5 s (200 on a saturated CPU lose a few to the 5 s
  limit: every hook starts a worker, half of a burst's CPU, issue #335). The hook and a worker with nothing to send never
  import the network stack (`urllib.request` pulls in `ssl`, `http.client`
  and `email`, a third of a process's start-up CPU), and a process builds
  one opener, not one per post (a fresh one costs 37 ms of CPU and left
  garbage that took a 100,000-turn import to 80 MiB):
  `test/cursor-collector.test.js` checks both.
- The Antigravity collector (`collectors/antigravity.py`, copied to
  `~/.gemini/ai-activity-antigravity.py`, or under `GEMINI_CLI_HOME`; hooks
  in `~/.gemini/config/hooks.json`) has `--post-invocation` (the
  `PostInvocation` hook, answers `{}`) and `--hook` (`Stop`, answers
  `{"decision":"stop"}`): both start a detached `--hook-worker`, unless the
  environment says it is the quota probe
  (`AI_ACTIVITY_ANTIGRAVITY_QUOTA_PROBE=1`), and exit 0. Both run from the
  top of the file, before the imports the collecting needs (urllib, sqlite3,
  ssl…: about two thirds of the start-up time), so keep everything a hook
  needs above that line, and import nothing heavy there. The URL opener
  is built once per process (it loads the CA certificates). The worker holds
  `antigravity-waiter.lock` until it has `antigravity.lock` (one active, one
  waiting), then waits two seconds for the metadata to land. Run without
  flags it collects in the foreground (exit 1 on failure). Reading a large
  history has no time limit, on purpose; what does not depend on its size
  has one, since a pass holds `antigravity.lock` (issue #349). An upload has
  60 s in all (`post`: the exchange runs in a daemon thread given up at the
  deadline, which also covers the name lookup and a drip-fed answer, on every
  OS) besides the 30 s socket timeout. Busy databases have 5 s per pass
  together (`begin`: only time spent waiting for a lock counts); after that a
  locked one fails at once, the others are still read, and the run exits 1.
  Any failed token upload starts a back-off noted in the target's checkpoints
  as `"retry": {failures, failed_at, retry_at}`: 30 s doubling to 15 minutes,
  or a longer `Retry-After` of at most a day. Runs check it with the lock
  held, before any database is opened, and stop with a stderr line and exit 1.
  An accepted request removes it. It is ignored when it cannot be right: a
  failure in the future (the clock moved back), a wait of over a day, or
  values of another type. v6's `upload_retry_at` (429/503 only) is dropped.
  The quota probe keeps its own delays in `antigravity-quota.json`.
  Checkpoints are `~/.cache/ai-activity/antigravity.json` (per target and
  conversation database, saved when a pass ends, even a failed one, and not
  rewritten when nothing changed). A database whose `stamp` changed is read
  again, but only rows whose content digest (`rows`: 72 bits each, base64) is
  not recorded are parsed (issue #347). "After the last `idx`" would miss rows
  rewritten in place. A digest is recorded once nothing outside the row can
  make it count any more: accepted, without usage, or never readable. An
  undated row has none, since its `steps` row may come later. A step is
  ambiguous when two responses share it, one of which may be in a row that was
  not parsed: the rows and `steps` containing the step id's bytes are decoded
  to tell, so the dates are those of a full read. Digests written by another
  `VERSION` are ignored. Pending rows of all databases share requests
  (`Uploads`, issue #348: 1,000 rows, 200 KB); `stamp` and `rows` are
  recorded by the request that holds the database's last pending row, `sent`
  by each accepted one, so a refusal midway resends nothing accepted. The
  opt-in quota probe has `antigravity-quota.json` and
  `antigravity-quota.lock` (§5).
- One-command install: `GET /install.sh` and `GET /install.ps1` (no
  session) are `collectors/install.py` with the five collectors and the
  OpenCode plugin embedded (`server/lib/installer.ts`, built at start; the
  Docker image copies `collectors/` for it), wrapped for sh and for
  PowerShell (base64, ASCII only; run through `iex`, so it throws rather
  than `exit`s). Run as
  `curl -fsSL <server>/install.sh | AI_ACTIVITY_URL=… AI_ACTIVITY_KEY=… sh`
  or `$env:AI_ACTIVITY_URL=…; $env:AI_ACTIVITY_KEY=…; irm <server>/install.ps1 | iex`:
  the key is never in a URL and ends up only in the installed collectors
  (mode 600). It installs the tools found (or `AI_ACTIVITY_TOOLS`), copies
  each collector where the README puts it, writes the README's Linux/macOS
  commands (`~` when the file is at the README's path, else absolute; on
  Windows, the installing interpreter's absolute path; `CODEX_HOME`,
  `GEMINI_CLI_HOME` and `XDG_CONFIG_HOME` move Codex's, Antigravity's and
  OpenCode's folders), merges
  into `settings.json` / `hooks.json` without touching other entries or
  another statusLine (unless `AI_ACTIVITY_FORCE=1`; Claude Code's hooks
  are installed either way, so only its quotas go missing), writes only what
  changed (through symlinks, to their target), reads every config before
  writing anything (an invalid one changes nothing), checks the server and
  key first (a redirect or a 401 is fatal: the collectors' POSTs never
  follow a redirect; an unreachable server or another HTTP error only
  warns) and refuses root unless
  `AI_ACTIVITY_ALLOW_ROOT=1` (`test/install.test.js`, on Linux and
  Windows). Settings → Devices copies both commands per device; the owner's
  profile links there in a one-line box under the tools.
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
