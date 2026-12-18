# Architecture and authentication

[Project guide](../AGENTS.md) · Section numbers refer to the guide.

## 3. Architecture

```
Claude Code hooks (tokens) + statusLine (quotas) → collectors/claude-code.py
Codex Stop hook → collectors/codex.py
Cursor afterAgentResponse hook → collectors/cursor.py
OpenCode plugin → collectors/opencode.py
Antigravity hooks → collectors/antigravity.py
(python3, detached, on the user's device; README.md)
   │  HTTPS  Authorization: Bearer <device key> (never in the URL)
   ▼
Node server (Hono + TypeScript, server/) + SQLite (better-sqlite3)
   │  serves the static web root (STATIC_DIR, default web/dist) + JSON APIs
   ▼
Browser dashboard (web/: Svelte 5 + TypeScript, built by Vite)
```

```
server/
  index.ts          boot: config, DB, listen
  app.ts            Hono app: /api mount, viewer-auth gate, static + SPA fallback
  config.ts         env → Config (PORT, DB_PATH, STATIC_DIR, BACKUP_DIR, GITHUB_*, PUBLIC_URL, LITELLM_PRICES_URL,
                    ALLOWED_GITHUB_LOGINS)
  db/schema.ts      open + migrate (runs pending migrations)
  db/migrations.ts  ordered schema migrations (PRAGMA user_version)
  db/queries.ts     every SQL statement lives here
  lib/ingest.ts     payload normalizers, one per tool slug
  lib/viewer-auth.ts  viewer sessions + setup code throttling
  lib/github.ts       Sign in with GitHub: authorize URL, code exchange, profile
  lib/accounts.ts     username = GitHub login (stale holders moved), profile sync
  lib/setup.ts        one-time setup code for the first account
  lib/avatar.ts       profile picture link allowlist
  lib/installer.ts    /install.sh, /install.ps1 (collectors/install.py + collectors)
  lib/backup.ts       consistent snapshots, retention, restore
  lib/client.ts       client address + HTTPS behind the tunnel or TRUST_PROXY
  lib/rate-limit.ts   token buckets + LIMITS (ingest, public reads, per user, OAuth)
  lib/litellm.ts      LiteLLM price list: fallback pricing catalog, cached next to the DB
  lib/headers.ts      security headers on every response (HSTS over HTTPS only, CSP on HTML)
  lib/http.ts
  lib/preview-seed.ts  pull request previews only: validated settings and generator of fictional activity
  routes/           auth, ingest, usage (public profiles + leaderboard),
                    friends (signed-in GitHub follows), devices,
                    account (own layout, deletion; admin users, overview,
                    pricing, settings, preview seed), analytics (site analytics)
shared/types.ts     API response types shared with the web client, TOOLS
shared/quota-pools.ts  quota window lengths, quota pools per tool (QUOTA_POOLS)
shared/pricing.json    priority pricing file: verified rates and aliases (edit this one)
shared/pricing.ts      API-equivalent value: lookup, priceGroup / explainPrice
shared/collectors.ts   collector versions: latest and minimum per tool
shared/litellm.ts, shared/pricing-drift.ts  LiteLLM list parsing and the weekly pricing drift comparison
scripts/            backup, restore, pricing-drift, dev-env (.env for `npm run dev`),
                    bench/ (collector overhead, one script per collector; §3, not in `npm test`)
web/
  src/lib/api.ts          typed fetch client (401 → UnauthorizedError)
  src/lib/view-model.ts   what components render (DashboardVM)
  src/lib/live.ts         API responses → DashboardVM ("Unavailable", never guessed)
  src/lib/demo.ts         FICTIONAL /demo dataset → DashboardVM (always labeled)
  src/lib/series.ts       pure helpers: dense day series, streaks, calendar grid
  src/lib/format.ts       number, day, duration and "ago" formatting
  src/lib/dashboard.svelte.ts  state: provider, auth status, GitHub sign-in, 5 s refresh
  src/lib/auth-errors.ts  ?auth_error=<code> → message (known codes only)
  src/lib/confirm-delete.svelte.ts  danger zone flows (typed phrase; sign in again if too old)
  src/App.svelte          routes the pages; renders the site chrome once
  src/components/         StatsRow (StatCard), ActivityChart (Heatmap,
                          TrendChart), QuotaCard (Claude Code, Codex,
                          Antigravity: one column per quota pool;
                          ToolHeader, QuotaWindow, Meter), OpenCodeCard
                          (wraps ActivityToolCard, the card of a tool
                          without quota windows),
                          ProfilePanels (the dashboard rows and their
                          drag-and-drop editor), ProfileWidget (the usage widgets),
                          TodayByTool,
                          Conversations, DevicesPanel,
                          DangerZone (DangerAction), AccountMenu,
                          SiteHeader, ProfilePanel, UsersPanel,
                          AuthPanel, Leaderboard, Friends,
                          AdminOverview, PricingPanel, …
  src/styles/tokens.css   design tokens — components only use these variables
```

Components never branch on live vs demo: both sources map into the same
`DashboardVM`, so the "demo is always labeled" rule lives in `demo.ts` only.

- The server derives the user from the ingestion key (`devices.key_hash`);
  viewers are users linked to a GitHub account (`users.github_id`), and every viewer
  API is scoped to the signed-in user (`c.get("userId")`, set by
  `viewer-auth.ts`). Sessions live in `viewer_sessions` (token stored as a
  SHA-256 hash), so they survive restarts.
- The first account is created with the setup code, printed only in the
  server log: whoever reaches the public address first cannot take it.
- GitHub sign-in (`routes/auth.ts`): `POST /api/auth/github` keeps the
  sign-in in memory under a random `state` (10 minutes; mode sign-in,
  first account or sign in again, and where to come back) and sets it in an
  HttpOnly `gh_oauth` cookie on `/api/auth/github`; GitHub sends the
  browser to `/api/auth/github/callback`, which needs that same state in
  query and cookie (once only), exchanges the code server to server and
  reads `/user`. A restart drops sign-ins in progress.
- Cookie names (issue #188): over HTTPS (the Secure-cookie check, §6) the
  session cookie is `__Host-dash_session` and the state cookie
  `__Host-gh_oauth` (on `/`: the prefix requires it, so it rides along
  with every request for its 10 minutes). Browsers refuse a `__Host-`
  cookie set with a `Domain`, so another host under production's parent
  domain cannot toss in a session or a state (login CSRF). Only those
  names are read over HTTPS; the unprefixed `dash_session` and `gh_oauth`
  (on `/api/auth/github`) are plain HTTP's, for local dev. Deploying this
  signed everyone out once. The account is
  found by GitHub numeric id; its username follows the login. Another
  account still holding a login GitHub gave to someone else becomes the
  first free `<name>-<id>`, `<name>-<id>-2`… until it signs in again
  (`server/lib/accounts.ts`).
