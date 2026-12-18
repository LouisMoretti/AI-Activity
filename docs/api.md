# Viewer and device APIs

[Project guide](../AGENTS.md) · Section numbers refer to the guide.

## 6. Viewer + device APIs

Viewer (cookie session after a GitHub sign-in; every viewer API answers
`401` without one, including before the first account exists):

- `GET /api/auth/status` → `{authenticated, user, setup_required, signup_open, github_sign_in}`
  (plus `preview: true` on a pull request preview; `user` is `{id, username, display_name, avatar_url, is_admin}` or null;
  `setup_required` while no account exists, unless `ALLOWED_GITHUB_LOGINS`
  is set; `github_sign_in`: sign-in is
  set up, else nobody can sign in), `POST /api/auth/logout`
- `POST /api/auth/github {next?, setup_code?, reauth?}` → `{url}`: the
  GitHub authorize page to send the browser to (`503` if GitHub sign-in is
  not set up). `next` is where to come back: a path starting with one `/`,
  with no backslash, whitespace or control character (browsers drop tabs
  and newlines from a `Location`, so `/<tab>/evil.example` would leave the
  site), then resolved (dot segments: `/a/..//evil.example` is
  `//evil.example`) and checked again; that normalized path is what every
  redirect uses. Anything else is `/`. While no account exists it needs `setup_code` (wrong or
  missing → `401`, `409` if the server has none; throttled below; the code
  ignores case, spaces and dashes): that sign-in creates the first
  account, admin. With `ALLOWED_GITHUB_LOGINS` (§2) there is no code: the
  first listed login to sign in gets it. `reauth: true` (signed in, else
  `401`) signs the same account in again, for the danger zone.
- `GET /api/auth/github/callback?code&state` (GitHub sends the browser
  here) → `302` to `next` with a new session. A failure goes to the
  sign-in page, still headed for `next` (`/?next=<next>&auth_error=<code>`),
  or back to `<next>?auth_error=` for `reauth`, so Settings says why; with
  its state gone (a restart, another tab's sign-in), a signed-in viewer
  lands on `/settings?auth_error=expired`. The codes: `denied`
  (cancelled on GitHub), `expired` (unknown, reused, other-browser or
  10-minute-old state; a state that is not this browser's leaves its
  cookie alone), `github` (the exchange or `/user` failed), `disabled`,
  `setup`, `exists` (a first-account sign-in after one was made), `closed`
  (sign-up closed, new GitHub user), `too_many` (5 new accounts from one
  client in an hour, counted once made), `other_account` (`reauth`
  with another GitHub account: the session stays as it was), `not_allowed`
  (a GitHub account not in `ALLOWED_GITHUB_LOGINS`). The web
  client shows a fixed message per code.
- `GET /api/profiles` → enabled accounts `{username, display_name, avatar_url}`,
  **no session needed** (the public leaderboard lists them too).
- Public profile pages, **no session needed**: `GET /api/u/:username` →
  `{username, display_name, avatar_url, panels}` (`panels`: the dashboard
  rows, §1; read with every refresh, so a saved layout reaches visitors
  within 5 s), and the usage routes below under
  `/api/u/:username/` (`404` if unknown or disabled). They are the only
  copy: the signed-in viewer reads their own page through them too.
  Nothing private has a public route: devices, account and users
  always need a session and only ever act on the signed-in user.
- Setup code attempts are throttled: 10 failures per client or 50 in
  total per 15 min → `429` with `Retry-After` (the global cap locks
  everyone out, owner included, until the window ends). Each attempt
  counts as a failure first (a parallel burst cannot slip through) and a
  right code only takes back that one attempt. The client
  (`server/lib/client.ts`) is `CF-Connecting-IP` from localhost (the quick
  tunnel or the Vite proxy); the last `X-Forwarded-For` address from a
  `TRUST_PROXY` peer (the Caddy container; earlier entries can be forged);
  else the socket address. The session cookie is `Secure` when the request
  is HTTPS (`X-Forwarded-Proto` counts only from those same proxies). An
  invalid `TRUST_PROXY` stops the server at start.
- Every `/api` request other than GET must be `Content-Type:
  application/json` (`415` otherwise) and not `Sec-Fetch-Site: cross-site`
  (`403`): a cross-site HTML form could otherwise post JSON-looking
  `text/plain` and start a sign-in for the visitor.
- The profile is GitHub's, updated at each sign-in: nothing to edit (no
  `POST /api/account`). Only the dashboard layout is the owner's:
  `POST /api/account/panels {rows}` → `{rows}` (validated: known panels,
  the quota view only for Claude Code, Codex and Antigravity, one card per
  `full` row, three per `thirds` row and one or two otherwise, no duplicates
  or other fields, else
  `400`). Profile pictures are links, never uploads: every
  visitor's browser loads them (public pages, open sign-up), so only
  `https` images from GitHub, Gravatar or Imgur are kept
  (`server/lib/avatar.ts`, per-host path check, no credentials or port);
  anything else GitHub gives is dropped (initial shown). Hosts that show
  the uploader access logs would let anyone track every viewer's IP. The
  client loads them with `referrerpolicy="no-referrer"`.
  `POST /api/account/delete-activity {confirm}` (`confirm` must
  be `DELETE_ACTIVITY_PHRASE`, `"delete my activity"`, else `400`; the
  session must be under 10 minutes old, else `403 {reauth: true}`: the
  client offers "Sign in with GitHub again" (`reauth`, the same GitHub
  account only), which a stolen cookie cannot do, and comes back to
  Settings) deletes the signed-in user's `usage_events` and `quota_snapshots` in one
  transaction, keeps the deleted message ids and sets
  `activity_cleared_at` (§5) → `{ok, deleted: {events, quotas}}`. The
  account, profile, devices, keys and sessions stay.
  `POST /api/account/delete {confirm}` (`DELETE_ACCOUNT_PHRASE`,
  `"delete my account"`; same checks) deletes the account and everything
  tied to it in one transaction: usage, quotas, deleted ids, devices and
  their keys, every session, the user row → `{ok, deleted: {events, quotas,
  devices}}`. The account is local to this server: signing in again later
  with the same GitHub account creates a new, empty one, and the GitHub
  login itself is managed by GitHub, not here (nothing is reserved or
  released by this site). The last enabled admin gets `409` (checked inside
  the transaction): make another account admin first. The client then signs
  out.
  Both erase for real: `secure_delete` zeroes the freed pages and the WAL
  is truncated after (`erasing` in `queries.ts`; best effort: a reader
  holding an old snapshot keeps the WAL until the next checkpoint
  overwrites it); backups made before
  keep the data until pruned (`-pre-v<N>` ones until an admin deletes
  them), and the panel says so. Nobody can delete another user's activity
  or account (admins included). Both run synchronously and hold up every
  other request while they work (seconds for hundreds of thousands of
  events), and `deleted_events` keeps one id per deleted message until
  the account goes: fine for a public instance at this scale, to bound if
  it ever serves many accounts.
- Admin only (`403` otherwise): `GET /api/users`, `POST /api/users/:id/admin {is_admin}` (grant or remove admin
  rights, never your own, so an admin always remains),
  `POST /api/users/:id/disable|enable`. A disabled account cannot sign
  in and its device keys are rejected at ingest; admins cannot disable
  themselves, so one enabled admin remains.
- Site analytics: `POST /api/analytics/view {page, referrer?, visitor?, via?}`
  (a page category from a fixed list, else `400`; the referrer's host name
  only; `visitor`: the browser's id, 32 hex digits, else ignored;
  `via: "sign-in"` for the return from a sign-in provider) and
  `POST /api/analytics/ping {page, visitor?}` (the online heartbeat,
  memory only), no session, rate limited apart (below); both `204`.
  `GET /api/admin/analytics` (admin) → `{days, unique_visitors, pages,
  sources, sign_ins, online, api, rate_limited}`: 30 UTC days (zeros included; `visitors`,
  `new_visitors`, `returning_visitors`, `pageviews`, `signups`), top pages
  and referrers, `online: {now, pages, minutes}` (`minutes`: distinct
  visitors per minute, the last 60, oldest first), `api: {days (calls,
  clients), routes, origins, clients}` and `rate_limited: {days (hits,
  clients), scopes}`.
- Admin panel (admin only): `GET /api/admin/overview` → server-wide counts
  (accounts, disabled, live devices, events, sessions, last event).
  `GET /api/admin/pricing` → `{pricing_version, priority: {prices,
  aliases}, litellm: {url, fetched_at, models, error}, unpriced: [{tool,
  model, reason, tokens, events, accounts, last_seen}]}` (all accounts, all
  time, most tokens first): what to add to `shared/pricing.json`. The
  unpriced scan is cached until usage or the LiteLLM catalog changes;
  `POST /api/admin/pricing/refresh` downloads the list now and returns its
  `{url, fetched_at, models, error}` status.
  `GET /api/admin/settings` → `{signup_open}`, `POST /api/admin/settings
  {signup_open}` opens or closes account creation (stored in `settings`;
  open by default). Closing it never affects existing accounts.
  `GET` / `POST /api/admin/preview-seed` read and run the preview's sample
  data generator (§2, Pull request previews); `404` outside a preview.
- Rate limits (`LIMITS` in `server/lib/rate-limit.ts`, token buckets in
  memory: they reset when the server restarts). Over one → `429` with
  `Retry-After`:
  - public reads (`/api/u/…`, `/api/leaderboard`, `/api/profiles`): 300
    per client (the client address above), refill 5/s. With the default
    layout a dashboard polls seven of them every 5 s, in one round trip
    (the profile with its layout, summary, activity, conversations, quotas
    while a quota card is shown, plus a summary and sessions per details
    card), so two tabs fit behind one address. Hidden panels read
    nothing. Every panel at once polls fifteen (Today by hour and the rank
    are read at most once a minute): one tab fits; two such tabs behind one
    address run out after about five minutes. A
    rate-limited refresh keeps the page as it was (the web client does
    not show it as "Could not reach the server");
  - signed-in routes (`/api/friends`, `/api/devices`, `/api/account`,
    `/api/users`, `/api/admin`): 120 per user, refill 1/s;
  - at most 20 live devices per account (`POST /api/devices` → `409`;
    revoking one frees a slot);
  - starting a GitHub sign-in (`POST /api/auth/github`): 60 per client,
    refill one per 2 s (visitors behind one address, #102, still sign
    in). GitHub's callback is not limited: it only works with a state
    this server handed out, once;
  - site analytics posts (`/api/analytics/view`, `/ping`): 60 per client,
    refill one per 2 s (a visible tab pings twice a minute);
  - ingest: per device key (§5). Health and the rest of `/api/auth/*` are
    not rate limited (the setup code and sign-ups have their own limits
    above).
- Public reads (`/api/u/…`, `/api/leaderboard`) are cached in memory until
  the database changes (this server's writes or the CLI's) and for 30 s at
  most (`readCache` in `server/lib/http.ts`).
- `GET /api/leaderboard?days=1..730|all&rank=tokens|value` (default 30 and
  tokens; the UI uses 7, 30 and all), **no session needed** → every enabled
  account, ranked by tokens in the period, or by API-equivalent value
  (accounts with nothing priced after the others, then by tokens)
  (`tokens`, `sessions`, `events`, `value`,
  `active_days`, `top_model`, `last_active` (null when idle),
  `current_streak`), plus `rank`, `totals` (with `value`), `accounts`,
  `by_model` (each with `value`), `pricing_version` and a 364-day
  global `activity` ending on `day`. Disabled accounts never appear.
- Usage, public, under `/api/u/:username/`:
  - `stats?days=30&tool=claude-code`
  - `activity?days=364&tool=...` (local-day buckets for the heatmap,
    the `days` days ending on the owner's today)
  - `quotas` (current window per account, tool + limit type; see §5)
  - `summary?tool=...` (`day`: the owner's today; all-time and today's
    tokens, sessions, events and API-equivalent `value`, each split
    `by_model` and `by_tool` (rows with their `value`);
    `last_event_at`: the latest measured event; `pricing_version`)
  - `hours` (`day`: the owner's today, `current_hour` on the owner's
    clock, today's tokens per local hour and tool, each event on its own
    recorded offset; "Today by hour")
  - `rank` (the seven-day leaderboard's rank by tokens, its account count,
    the profile's tokens and the nearest account above or below; same
    window, accounts and order as `/api/leaderboard?days=7`, without its
    calendar)
  - `sessions?limit=10&offset=0&tool=...` (grouped by unique session id,
    with latest `context_used_pct` / `context_window_size`, each session's
    API-equivalent `value` and reasons for unpriced tokens, plus `total`
    for paging)
- `GET /api/devices` (never the keys, only `key_prefix` and `has_key`;
  `collectors`: per tool it posted for, `{tool, version, seen_at, newest,
  latest, outdated}` (`version`: the lowest still posting, §4, not one an
  update replaced; `seen_at`: when it last posted; `newest`: that of the
  last post), which Settings → Devices shows, outdated ones
  in warning color with how to update),
  `POST /api/devices {name}` (returns the key), `GET /api/devices/:id/key`
  → `{key}` (one key per request, own live devices only, `404` otherwise),
  `POST /api/devices/:id/revoke` (also forgets the key). A device is a
  machine: one key serves every tool on it (the tool comes from the ingest
  URL). Keys are stored in `devices.key` so the owner can copy them again
  (they only allow posting usage); ingest looks them up by `key_hash`.
  Keys made before that column existed are hash only: not copyable.
