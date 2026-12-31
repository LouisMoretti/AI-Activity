# Ingestion and payload mappings

[Project guide](../AGENTS.md) · Section numbers refer to the guide.

## 5. Ingestion API

`POST /api/ingest/<tool>` with header `Authorization: Bearer <device key>`.
The tool slug in the URL picks the payload normalizer
(`server/lib/ingest.ts`, one entry per slug): `claude-code`, `codex`, `cursor`, `antigravity` and `opencode` (`TOOLS` in
`shared/types.ts`). There is no default: a bare `/api/ingest` and unknown slugs → `404`.
Unknown or revoked keys → `401`. Small JSON bodies only (256 KB max).
Rate limits per device key **and tool** (one key serves every tool on a
machine: a Claude Code import never holds up Codex), all `429` with
`Retry-After`:

- 300 requests, refill 5/s: batches that write rows, and posts with only
  quotas / context.
- 3,000 replays, refill 50/s: batches whose messages were all stored
  already (the request is given back and charged here instead). A
  collector whose progress was reset, or that got a new key, resends its
  whole history, so replays need this much larger budget.
- 100,000 rows written (stored or updated), refill 100/s. A batch is charged
  what it wrote, after the fact, so it can push the device into debt;
  while in debt, a batch that would write rows is rolled back (`429`) but
  its quotas and context are still recorded, and replays still pass. A
  backlog therefore always drains, at the refill rate once past the burst,
  which allows 100,000 rows for a history import.

The payload's `tool` is optional; when present it must equal the slug
(`400` otherwise).

Collector versions: every payload carries `"collector": {"name": "<slug>",
"version": N}` (`COLLECTOR_VERSIONS`, `shared/collectors.ts`). Missing, a
different name or not a positive integer counts as version 0. The version
is recorded per device and tool (`collector_versions`, §4). Behind the
latest, the answer carries `"update": {"latest": N, "minimum": M}` (the
post is still accepted). Below `MIN_COLLECTOR_VERSIONS` (0 for every tool
until a breaking change needs one), the post is refused with `426` (same
`update`, no usage stored; its version is recorded): the collectors keep their offsets, so the
backlog goes out once updated. An empty body (`{}`, the installer's key
check) is neither recorded nor refused.

A batch of transcript messages (what the README collector sends):

```json
{
  "messages": [
    {
      "message_id": "msg_011CfQ1q3CGJXyE6UmWhehGs",
      "session_id": "7d891161-…",
      "model": "claude-opus-5-5",
      "occurred_at": 1790334657,
      "utc_offset_min": 120,
      "usage": {
        "input_tokens": 2,
        "output_tokens": 281,
        "cache_creation_input_tokens": 19373,
        "cache_read_input_tokens": 20882
      }
    }
  ],
  "rate_limits": {
    "five_hour": { "used_percentage": 23.5, "resets_at": 1738425600 },
    "seven_day": { "used_percentage": 41.2, "resets_at": 1738857600 }
  },
  "context": { "session_id": "7d891161-…", "used_pct": 42, "window_size": 200000 },
  "occurred_at": 1790334657,
  "account_ref": "default",
  "collector": { "name": "claude-code", "version": 1 }
}
```

→ `{ok, messages, stored, updated, deduped}` (plus `update` for an outdated
collector). One flat event is also
accepted: its `event_id` is the message id (`usage`, `session_id`, `model`,
`occurred_at` at the top level) → `{ok, stored, updated, deduped, event_id}`.

Notes:

- Dedup: `event_id` = Anthropic message id, stored once. Claude Code writes
  a response in several transcript entries, sometimes a partial one (a few
  output tokens) before the final one: a message seen again with more
  output tokens replaces the stored counts (`updated`), anything else is a
  replay (`deduped`). A message id stored by another account is never
  touched. The collector resends the recent messages on every refresh;
  that is safe by design.
- Entries without an Anthropic message id (`msg_…`; e.g. a random per-fire
  UUID) store no usage, and neither does a raw
  statusLine payload (`context_window.current_usage`): it re-fires with a
  partial then a final snapshot per API call, which counted about twice.
  Such a payload still records its quotas and context gauge.
- When messages of a session arrive, that session's old `snapshot` rows
  from 2 minutes before the oldest of those messages on are deleted, so the
  two never add up. The collector's first run sends whole transcripts, so
  every session still on disk is fully replaced.
- Context gauge: `context` (or a raw statusLine `context_window`) is put on
  the session's newest row; `recentSessions` shows the latest one.
- Empty messages (zero tokens) store no row.
- After a user deleted their activity (§6), a message they deleted (its
  id is in `deleted_events`, whatever time a skewed clock gives it) or
  dated up to then (`occurred_at <= users.activity_cleared_at`) stores
  nothing and counts as `deduped` (the collector moves on); quotas and the
  context gauge measured up to then are dropped. Resending local history
  never brings deleted messages back. The cutoff only moves forward: a device
  whose clock runs behind loses what it measured in the gap, even once
  its clock is right again. Quotas and context have no id: a device whose
  clock runs ahead (its times are capped at now) can replay one measured
  before the deletion; it is replaced within its window.
- `utc_offset_min` (minutes east of UTC, −720..840, quarter hours; else
  dropped → UTC) dates the event's local day (§4). A replay that carries
  one fills it on a row stored without (resending the history fixes old
  days); a stored offset never changes.
- Quotas: every window with a numeric `used_percentage` (or `used_pct`) is
  recorded, dated by the payload's `occurred_at` (capped at now). A device
  can post stale values (a terminal that has not called the API yet), so
  per `(account_ref, tool, limit_type)` the dashboard shows, among the
  rows measured in the day before the latest one, the window that resets
  last and its highest `used_pct` (usage only rises within a window;
  resets within 10 min of the latest are the same window, since Codex
  jitters `resets_at` by seconds between snapshots). A
  window whose `resets_at` is further away than its length (5 h, 7 days,
  31 days for unknown types; plus 10 min) is dropped at ingest, since it
  would pin the display. Cost fields are ignored.
- Antigravity quotas are recorded only for the `account_ref`s of
  `QUOTA_POOLS.antigravity` (`gemini`, `claude-gpt`; `shared/quota-pools.ts`),
  any other is dropped; each pool is its own quota, shown apart, never summed.

### Claude Code sources → payload mapping

| Source | Payload field |
| --- | --- |
| transcript `message.id` | `messages[].message_id` (dedup key) |
| transcript `sessionId` (also on subagent files) | `messages[].session_id` |
| transcript `message.model`, `timestamp` | `model`, `occurred_at` |
| device clock at `timestamp` (`time.localtime(t).tm_gmtoff // 60`) | `messages[].utc_offset_min` |
| transcript `message.usage` (4 counters) | `messages[].usage` |
| transcript `message.usage.cache_creation` (`ephemeral_5m_input_tokens`, `ephemeral_1h_input_tokens`) | `messages[].usage.cache_creation` → `cache_write_1h_tokens` |
| transcript `message.usage.speed` / `service_tier` / `inference_geo` | `messages[].speed` / `service_tier` / `inference_geo` → `service_tier` (`fast` when `speed` is), `inference_geo` |
| statusLine `rate_limits.*` | `rate_limits` snapshots (absent → "Unavailable") |
| statusLine `context_window.used_percentage` / `context_window_size` | `context` gauge, never summed |

Transcripts: `~/.claude/projects/<project>/<session>.jsonl`, subagents in
`<session>/subagents/agent-*.jsonl` (same `sessionId`, never in the main
file). Only ids, model, time and counts leave the device, never content.

### Codex sources → payload mapping (`POST /api/ingest/codex`)

Same batch shape (`messages`, `rate_limits`, `context`, `occurred_at`,
`account_ref`), with Codex's own field names:

| Rollout source | Payload field |
| --- | --- |
| `token_usage_record.response_id` (`resp_…`) | `messages[].response_id` (dedup key) |
| older rollouts (no records): `token_count` → `tc_<session>_<thread total>` | `messages[].event_id` |
| `token_usage_record.session_id` / `session_meta.id` | `messages[].session_id` |
| latest `turn_context.model` (or `thread_settings_applied`) | `messages[].model` |
| latest `thread_settings_applied.service_tier` / `model_provider_id` | `messages[].service_tier` / `model_provider` (a provider other than `openai` stores the model as `provider/model`, never priced as OpenAI's) |
| `token_usage_record.usage` (`input_tokens`, `cached_input_tokens`, `cache_write_input_tokens`, `output_tokens`) | `messages[].usage` |
| machine clock at the line's `timestamp` | `messages[].utc_offset_min` |
| `token_count.rate_limits.primary` / `secondary` (`used_percent`, `window_minutes`, `resets_at`) | `rate_limits` → `five_hour` (300 min) / `seven_day` (10080 min); other lengths dropped |
| `token_count.info.last_token_usage.total_tokens` / `model_context_window` | `context.used_tokens` / `window_size` → `used_pct` |

- OpenAI counts cached input inside `input_tokens` (and reasoning inside
  `output_tokens`): stored input is `input_tokens − cached − cache write`,
  so a response's stored total equals Codex's `total_tokens`. Codex's own
  "tokens used" line excludes cached input and is smaller.
- `thread_token_usage` / `total_token_usage` are cumulative and never
  stored; older rollouts repeat `token_count` lines, which map to the same
  id. Other ids (not `resp_…` / `tc_…`) store no usage.
- `occurred_at` of a batch is when Codex measured its rate limits (the
  `token_count` line), so a replayed backlog never overrides newer values.
- One batch can hold several rollouts. `rate_limits`, `context` and
  `occurred_at` are then the last one's, and `snapshots` has the others', in
  order: `[{"context": …, "rate_limits": …, "occurred_at": …}]`, each under the
  same rules (capped time, deletion cutoff) and applied before the batch's own.
  At most 100 are read, and the answer says how many (`"snapshots": N`). A
  server from before them stores the responses, ignores the snapshots and
  does not answer with that count: the collector then posts each rollout's
  context and limits on their own (`messages: []`) before its progress moves.
  Payloads without `snapshots` (collectors before v5) are unchanged.

### OpenCode sources → payload mapping (`POST /api/ingest/opencode`)

`{messages: [...]}`, one entry per assistant message of `opencode.db`
(`data` is JSON). OpenCode 1 (1.18 schema) and OpenCode 2 (2.6 schema) are
the same tool, `opencode`:

| Database source (OpenCode 1) | Payload field |
| --- | --- |
| `message.id` (`msg_…`) | `messages[].message_id` → stored as `opencode:<id>` |
| `message.session_id`, walked up `session.parent_id` to the root | `messages[].session_id` |
| `data.providerID` / `data.modelID` | `provider_id` / `model_id` → model `provider/model` |
| `data.time.completed` (else `created`), ms | `occurred_at` (s) |
| machine clock at that time | `messages[].utc_offset_min` |
| `data.tokens.input` / `output` / `reasoning` / `cache.read` / `cache.write` / `total` | `usage.input_tokens` / `output_tokens` / `reasoning_tokens` / `cache_read_tokens` / `cache_write_tokens` / `total_tokens` |

- OpenCode 2 has the same fields in `session_message` (`type` `assistant`,
  and `compaction` when it has tokens) and `session_v2.parent_id`, except
  `data.model.providerID` / `data.model.id` and no `total`. Messages it
  migrated from version 1 keep their id and are sent from `message` while
  that table exists.
- The `opencode:` prefix is required: OpenCode ids look like Anthropic ids
  (`msg_…`) and must never collide with them. Other ids store no usage.
- OpenCode 1.18 counts reasoning apart from output (its `total` adds it):
  stored output is `output + reasoning`. When `total` shows reasoning
  already inside output (`total = input + output + cache`, reasoning ≤
  output), it is not added twice. Input excludes the cache already.
  OpenCode 2 always stores reasoning apart, and sends no `total`.
- Subagent (child) sessions are sent as their root session, so a
  conversation counts once, like Claude Code subagents.
- A message still being written is sent with its partial counts and
  replaced by its final ones (more output tokens → `updated`).
- No `rate_limits` are recorded, whatever the payload holds: OpenCode has
  no 5-hour or weekly window. `cost` is never read. Billing mode per
  session (BYOK vs OpenCode's own) is not recorded yet: it cannot be told
  from the database (a zero cost is free, subscription or unknown price).
- After a refused or failed post the collector backs off before its next
  read: 30 seconds doubling to 15 minutes, or `Retry-After` (seconds or a
  date, at most a day) when longer. An accepted batch clears it.

### Antigravity sources → payload mapping (`POST /api/ingest/antigravity`)

`collectors/antigravity.py` (hooks: `PostInvocation` and `Stop` in
`~/.gemini/config/hooks.json`; README.md) reads the `gen_metadata` table of
each conversation database under
`~/.gemini/{antigravity,antigravity-cli,antigravity-ide}/conversations/*.db`
(read-only; `data` is an undocumented protobuf):

| Database source | Payload field |
| --- | --- |
| `data` 1.4.11 without a `chat.20` request_id (legacy), or 1.4.7 (else 1.4.11) with one (CLI 1.2.12; 1.2.16 and 1.5.26 repeat it in 1.4.11; a 1.4.7 that differs from 1.4.11 is a bot id: legacy), or `chat.20` request_id without a usage id | `messages[].response_id` → event `antigravity:<session>:<response>` |
| database file name | `messages[].session_id` → stored as `antigravity:<name>` |
| `data` 1.19 (`gemini-default` → null) | `messages[].model` |
| `data` 1.9.4 timestamp, else the unique `steps` row matching step 4 / response id 1.4.7 (legacy: bot 1.4.7) | `occurred_at` |
| machine clock at that time | `messages[].utc_offset_min` |
| `data` 1.4.2 / 1.4.5 / 1.4.9 + 1.4.10 (legacy: 1.4.1 + 1.4.2; otherwise 1.4.1, a per-model constant, and 1.4.3 total ignored) | `usage.input_tokens` / `cache_read_tokens` / `output_tokens` (text + thinking) |
| `agy usage --json` (agy ≥ 1.5.22; `agy -p /usage` from 1.1.11) buckets `gemini-*` / `3p-*` (else their group, `Gemini` / `Claude/GPT`), `window` `5h` / `weekly` | quota-only batch, `account_ref` `gemini` / `claude-gpt`, `rate_limits.five_hour` / `seven_day` (`used_percentage` = (1 − `remaining_fraction`) × 100, `resets_at` from `reset_time`) |

- The same response id in two conversation databases counts twice (the
  event id includes the session). Subagent conversations count on their
  own: the local format does not link them to a parent.
- A row without a response id, a timestamp (or a unique step match) or a
  valid protobuf is skipped with a warning, never dated by file mtime or
  import time. A database in an unsupported format, or unreadable other
  than busy, is skipped until it changes; a busy one fails the run.
  Rows of the request_id layout (CLI 1.2.12 and later, 1.5.26 included)
  whose model is not Gemini (Claude/GPT) stay skipped too: their field
  meanings are unverified, and input is never guessed. Antigravity's
  Claude/GPT usage is therefore not measured with current `agy`.
  Rows without a per-response id share their turn's request_id and count
  once (the largest response), never once per model call.
- Only new responses, or ones with more output tokens than accepted, are
  sent (partial then final counts, like the other tools); unchanged
  databases are not read, and unchanged rows of a changed one are not parsed
  again. Responses of several
  conversations share a batch (up to 1,000 rows and 200 KB). Cache writes and context are not recorded.
- Quotas are opt-in (`AI_ACTIVITY_ANTIGRAVITY_QUOTAS=1`): the probe runs the
  signed-in `agy`, which reaches Google's backend, and Antigravity's terms
  restrict third-party tools. Off, nothing but local metadata is read.
- Quota pools and windows mirror `QUOTA_POOLS` / `QUOTA_WINDOW_SEC`
  (`shared/quota-pools.ts`, `POOLS` / `WINDOWS` in the collector): the two
  pools are never summed. `agy` 1.5.22 or later runs `agy usage --json`
  (a subcommand: no prompt, no model; 30 s, 256 KB of output,
  `AGY_CLI_DISABLE_AUTO_UPDATE=true`); 1.1.11 to 1.5.21 the print-mode
  `/usage`; older ones are never probed (they may take it as a prompt).
  Either runs in an empty directory with stdin closed, without the
  Activity URL/key. A report other than `SUCCESS`, invalid JSON, and
  unknown, disabled, duplicate (same pool and window), other-window or
  out-of-range buckets are dropped.
- After a refused or failed usage upload the collector backs off before it
  reads any database again: 30 seconds doubling to 15 minutes, or
  `Retry-After` (seconds or a date, at most a day) when longer. An accepted
  batch clears it.
- Quota uploads back off on their own (five minutes after a failure, or
  `Retry-After`), so they never delay usage uploads.

### Cursor sources → payload mapping (`POST /api/ingest/cursor`)

`collectors/cursor.py` runs from the user `~/.cursor/hooks.json`
`afterAgentResponse` hook, installed at `~/.cursor/hooks/ai-activity-cursor.py`.
The installed source is `afterAgentResponse` alone; the collector also
accepts `stop` with the same dedup identity. Only metric fields are retained
in a private SQLite journal, `~/.cache/ai-activity/cursor.db`, before
answering `{}` and detaching a worker (one active uploader and one waiter).
The journal is local history, not a transcript. Short SQLite transactions
serialize updates without holding a transaction during network requests.
Indexed revisions select only new/changed turns, never the whole history.

| Hook source | Payload field |
| --- | --- |
| `generation_id` | `messages[].generation_id` |
| `conversation_id` (else `session_id`) | `messages[].conversation_id` |
| `model_id` (else `model`) | `messages[].model` (absent → null) |
| timestamp, else live hook receipt time, saved once | `occurred_at` |
| device UTC offset at that time | `utc_offset_min` |
| `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens` (camelCase aliases accepted) | `usage` with the same snake_case counters |

- Stored event `cursor:<conversation>:<generation>` and session
  `cursor:<conversation>` cannot collide with other tools or conversations.
  Partial/final and replay rules apply; the original time/offset is retained.
- Raw hook input includes both caches (verified against the official Cursor
  agent package `2026.09.28-64d2043`; README links the evidence). Stored
  input subtracts both caches, output includes reasoning, and caches stay
  separate. Cumulative session totals are never read.
- All four counters must be nonnegative safe integers. Cache sums above
  input and unsafe totals are rejected, never clamped into invented totals;
  missing usage, invalid ids and zero turns are skipped. The UI labels each
  recorded call as an Agent turn, not every inner model request. Quotas and
  context are never recorded, even if supplied.
- `cursor.db` keeps one checkpoint per target (eight recent targets), only
  advanced after a successful upload. Failures leave metrics intact; 429
  respects `Retry-After` seconds or dates, and other failures back off too.
  Retry on a later hook or run without `--hook`. A changed URL/key or
  `--replay` resends retained history. One compact row per turn is retained
  for replay; history grows, but checkpoint size and per-run memory do not.
  Legacy JSON metrics migrate once with original times/offsets; corrupt
  entries are quarantined and never block valid metrics. A damaged SQLite
  database stays in place for recovery, never silently reset.
- V1 covers local IDE Agent Chat / Cmd+K after installation. No old history
  import, Tab completion capture, cloud install or guaranteed CLI usage.
  Parent hooks may omit subagent tokens. Never fill these gaps by guessing.
  Tests use synthetic hook payloads; real IDE triggering is unverified.
- The installer merges user hooks only, preserves other commands, removes
  old AI Activity stop entries and keeps one afterAgentResponse entry. On
  Windows it writes a PowerShell wrapper for absolute Python/script paths.
