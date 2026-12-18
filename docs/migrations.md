# Data model, migrations and backups

[Project guide](../AGENTS.md) · Section numbers refer to the guide.

## 4. Data model (SQLite, `data/dashboard.db`)

- `users` — viewer accounts (`username` unique, case-insensitive: the
  GitHub login, NOT NULL; `github_id` unique and NOT NULL, the GitHub
  numeric id; `display_name` and `avatar_url` from GitHub, NULL when GitHub
  has none; `is_admin`, `disabled`,
  `activity_cleared_at`: when the user last deleted their activity, §6;
  `panels`: the saved dashboard layout as JSON, NULL for the default one,
  so the default and new tools reach accounts that never saved theirs;
  saving the default layout stores NULL again; a value that no longer
  validates reads as the default).
  `deleted_events` — ids of the messages a user deleted (ids only), so a
  resend is refused (§5). Device, usage, quota and session tables carry
  `user_id`. `viewer_sessions` holds hashed session tokens with expiry.
- `settings` — server-wide key/value settings set from the admin panel
  (`signup_open`: `0` closes account creation; absent means open).
- `collector_versions` — per device, tool and collector version (`0`: from
  before versions), when it first posted (`first_seen_at`, never changed)
  and last posted (`seen_at`). Written for a new version, else at most
  hourly (every post comes here, and a write empties the public read
  cache). Settings → Devices shows the lowest version still posting: seen
  within a day of the tool's last post, and after every higher version
  first appeared (10 minutes of slack for uploads in flight during an
  update). A normal update is therefore not flagged, while an old copy
  still posting next to an updated one is, within an hour (issue #280).

- `usage_events` — one row per **Anthropic message id** (`event_id`,
  `source = 'message'`): that API response's tokens, model, session,
  device, date and `utc_offset_min` (the device's UTC offset then; NULL =
  UTC). Rows from the old statusLine snapshot collector have
  `source = 'snapshot'` and counted most API calls about twice; a session's
  snapshot rows are deleted from the time of its oldest message received
  (minus 2 minutes: a snapshot is stamped when the statusLine fired).
- `quota_snapshots` — one row per observed quota window
  (`five_hour`, `seven_day`): account, limit type, % used, reset time,
  measurement date (an unchanged value only moves the latest row's
  measurement date forward). Never summed; see §5 for which row is shown.
- Reads go through two covering indexes on `usage_events`
  (`idx_usage_user_read`: user, time, tool, session, model, token counts,
  offset; `idx_usage_user_session_read`: user, session, tool, time, token
  counts, offset). An index missing a covered column is rebuilt at start.
  Any new read query should be answerable from one of them.
- Migrations are versioned: `PRAGMA user_version` is the number of
  migrations a database has run, and `MIGRATIONS` in
  `server/db/migrations.ts` lists them in order. At open (server,
  `npm run backup` / `restore`), each pending one runs in its own transaction
  with its version bump, so a failure leaves the database at the last
  completed step. A database at a higher version than the code knows (made
  by a newer server) is refused at start. An existing database with
  pending migrations is backed up first (`<BACKUP_DIR>/dashboard-…-pre-v<N>.db`,
  N the version the upgrade reaches, not each migration's,
  never pruned), so an upgrade can be undone with `npm run restore`.
- To change the schema, append one function to `MIGRATIONS`, never edit or
  reorder a shipped one, and write it without "already done?" guards (it
  runs once per database). SQLite cannot alter a column in place: a type or
  constraint change rebuilds the table (create new, copy, drop, rename)
  inside that step.
- Migration 1 is the schema from before versioning (databases then are at
  version 0 with any subset of its changes applied), so it alone keeps
  idempotent checks. It also drops the leftovers of removed features
  (`usage_events.cost_estimated_usd`; the `billing_records`,
  `subscriptions`, `invites`, `app_settings` tables).
  `test/migrations.test.js` checks that a fresh database and older ones
  (`test/fixtures/schema-v0.sql`) end at the same schema with their data.
- Migration 2 removes legacy `snapshot` rows already covered by exact
  message rows: per user and session, every snapshot from 2 minutes before
  the session's oldest stored message on (the ingest rule, applied to
  databases whose collectors had already advanced their offsets before
  the 2-minute slack existed).
- Migration 3 adds `users.activity_cleared_at` and `deleted_events`.
- Migration 4 adds `collector_versions`.
- Migration 5 starts the database over for sign in with GitHub: it
  deletes every account and everything tied to them (usage, quotas,
  deleted ids, devices, collector versions, sessions, settings) and
  rebuilds the empty `users` table strict (`github_id` and `username` NOT
  NULL and unique; the pre-v5 `password_hash` column is gone; the other
  tables' foreign keys follow it by name), with the id sequences reset. Accounts
  from before could never sign in again. The backup made before the
  upgrade that ran it keeps it all (named after the version that upgrade
  reached, not 5: `-pre-v<N>`, N = `MIGRATIONS.length` then); people sign in with GitHub, make a device key in Settings, and the
  collectors send their whole local history again (their offsets are
  kept per server and key, §3).
- Migration 6 adds what an API-equivalent value needs besides model and
  counts: `usage_events.cache_write_1h_tokens` (of the cache writes, those
  to Anthropic's 1-hour cache; NULL: not recorded), `service_tier` (Claude
  Code's fast mode as `fast`, Codex's service tier) and `inference_geo`
  (Anthropic's region), and rebuilds `idx_usage_user_read` to cover them.
- Migration 7 adds the site analytics tables, apart from usage:
  `site_analytics_pageviews`, `site_analytics_visitors`,
  `site_analytics_signups`, `site_analytics_known_visitors` (browser id
  HMAC, first and last day seen), `site_analytics_api_calls`,
  `site_analytics_api_clients`, `site_analytics_rate_limited` (day, scope,
  hits) and `site_analytics_rate_limited_clients`.
- Migration 8 adds `users.panels` (NULL: the default layout).
- Migration 9 adds `collector_versions.first_seen_at` (rebuilt, NOT
  NULL); rows from before get their `seen_at`.

### Backups

`data/dashboard.db` runs in WAL mode: never copy the file while the server
runs (recent writes sit in `dashboard.db-wal`, and a copy can catch a
half-written page).

```bash
npm run backup                          # safe while the server runs
npm run backup -- --out /mnt/backups --keep-daily 7 --keep-weekly 4
npm run restore -- data/backups/dashboard-20260925-134052.db   # server stopped
```

- `backup` takes a `VACUUM INTO` snapshot (one self-contained file, every
  write committed before it started), writes it under a temporary name,
  runs `integrity_check` on it and only then names it
  `dashboard-YYYYMMDD-HHMMSS.db` (UTC; `-2`, `-3`… for more in the same
  second) in `BACKUP_DIR` (default `data/backups`, made mode 700; files
  are 600 from the moment they are created). It exits non-zero on any
  failure.
  Then it prunes: the newest backup of each of the last 7 days and of each
  of the last 4 ISO weeks stay. Only names of that exact shape are ever
  deleted (`-pre-v2`, `-pre-restore` copies and other files stay).
- Schedule it daily: in Docker, the compose file's `backup` service does
  (`BACKUP_EVERY_SEC`, default 86400; it starts once the app is healthy
  and retries a failed run after 5 minutes); else a cron line on the
  server, e.g.
  `15 3 * * * cd /srv/ai-activity && npm run -s backup`.
- Copy the backups **off the machine** too, or they die with its disk:
  e.g. `rsync -a data/backups/ backup-host:ai-activity/` or `rclone sync
  data/backups remote:ai-activity` (an rclone `crypt` remote encrypts
  them). Backups hold session and device key hashes and the copyable
  device keys; a backup made before migration 5 (pre-v5 data) also holds
  password hashes. The destination must be private.
- `restore` checks the backup (integrity, schema not newer than the code),
  refuses while anything has the database open (it must leave WAL mode,
  which needs every other connection gone), saves the current database as
  `…-pre-restore.db` (one it cannot read or back up, i.e. corrupt, is set
  aside as `dashboard.db.corrupt-<stamp>` instead), then replaces it and
  removes the stale `-wal` / `-shm`. Sessions are rolled back with it: users may have to sign in again,
  and events posted after the backup are missing: the collectors only send
  what their offsets say is new. Deleting `~/.cache/ai-activity/*.json` on
  a device makes its next run resend its whole local history (dedup makes
  that safe); Cursor uses `--replay` instead (keep `cursor.db`, its local
  history). A device pointed at a new server or given a new key does it
  on its own: offsets are kept per server and key (§3).

Counting rules:

- Conversations = `COUNT(DISTINCT session_id)`. User messages (separate
  from assistant replies and tool calls) are not counted yet (issue #6):
  nothing in the API or the UI shows a message count.
- Count each message id once, with its final counts (the transcript may
  write a partial entry first). Never store the statusLine's
  `context_window.current_usage`: it re-fires with a partial then a final
  snapshot per API call. Never sum cumulative counters (`total_input_tokens`, `total_cost_usd`) or
  observed quotas across devices of the same account.
- Missing data is displayed as "Unavailable", never interpolated.
- Days are local, like GitHub's contribution calendar: an event counts on
  `date(occurred_at + utc_offset_min * 60)`, the day where and when it
  happened, for every visitor, and never moves afterwards (DST and travel
  included). "Today", the end of a profile's calendar and its current
  streak use the offset of the owner's latest event that has one (UTC if
  none); the leaderboard's streaks too, per account, and its calendar ends
  on the latest of those days. A streak counts back from today, or from
  yesterday while today has no usage yet (it only breaks once a whole
  local day passes without any). Time ranges (`stats?days`, leaderboard
  periods) stay rolling windows of 24 h days.
