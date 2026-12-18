# Site analytics

[Project guide](../AGENTS.md) · Section numbers refer to the guide.

Site analytics are enabled by default, shown only in the admin panel, kept
in their own tables (apart from measured AI usage), and never sent to a
third party. They count:

- Page views of this site: page category (never the path or a profile
  name), external referrer host, visitors, new accounts. The return from a
  sign-in provider (marked in `sessionStorage`, with the provider's host,
  by the tab that left for it, 10 minutes: the return itself has no
  referrer, the callback's redirect is `no-referrer`) is stored as
  `sign-in:<its host>` and listed as "Sign-in
  returns", never as a referral, so another provider added later shows up
  on its own.
- Visitors: each browser keeps a random 128-bit id in `localStorage`
  (`web/src/lib/visitor.ts`; 13 months, then replaced; not a cookie) and
  sends it with each view and ping. A day's visitor row is an HMAC of the
  id **and the day**, so rows of different days cannot be linked (no visit
  calendar per browser); `site_analytics_known_visitors` keeps only the
  id's own HMAC with its first and last day seen, which marks each day's
  row new or returning when it is written and survives IP changes (mobile
  networks). The id key (`analytics_key` in `settings`) can stay in
  backups: a 128-bit random id cannot be guessed back. Without storage, a
  browser falls back to an HMAC of address + user agent under a key
  rotated every UTC day (never "new" or "returning"). That key, like the
  one for API and rate-limited clients, lives **in memory only**: an
  address can be enumerated, so a key kept in the database or a backup
  would let anyone holding one recover addresses. A restart therefore
  counts those clients again that day. README.md's "Site analytics"
  section tells visitors.
- Who is online: visible tabs ping every 30 s (on the refresh tick, so
  paused while hidden); a visitor that pinged in the last minute counts.
  That and the per-minute chart of the last hour live in server memory only.
- Reads of the public API (`/api/u/*`, `/api/leaderboard`,
  `/api/profiles`) by other sites and programs: route category, calling
  site host (`Origin`, else `Referer`; `none` from servers and scripts),
  client kind guessed from the user agent (curl, node, python, browser,
  bot…; the string is not kept) and distinct client addresses per day
  (daily hash). This site's own fetches (`Sec-Fetch-Site: same-origin`;
  without that header, a browser's request with no `Origin` or `Referer`)
  are not API reads. Cached answers count; refused ones count only as rate
  limited.
- Rate limits: every `429` the server answers (any limiter), by scope from
  a fixed set (`public.<route>`, `ingest.<tool>`, `auth.github`,
  `analytics.view`, `session.<route>`…) and distinct client addresses per
  day. A flood therefore adds one counter, not rows.
- Callers can invent hosts (Origin, Referer, the posted referrer),
  visitor ids and addresses, so each is capped per UTC day: 100 hosts for
  referrers (a sign-in return's host counts once with them) and for API
  origins, the rest as `other`; 2,000 visitors, 2,000 API clients and
  2,000 rate-limited clients, beyond which views and calls still count
  but add no row. The online view holds at most 2,000 visitors. Analytics
  posts have their own limit (§6).

Counts are buffered in memory and written once a minute (before an admin
read, and at shutdown), so analytics barely empty the public read cache.
They leave memory only once committed: a failed write is retried at the
next flush, and dropped after three failures in a row.
Daily rows are pruned after 90 days; first/last-seen rows 400 days after
the last visit. Unique visitors over 30 days: browsers with an id last
seen in them, plus each day's visitors without one.
