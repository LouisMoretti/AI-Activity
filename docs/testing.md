# Acceptance checks and live review

[Project guide](../AGENTS.md) · Section numbers refer to the guide.

## 7. Testing checklist (acceptance criteria)

1. Real Claude Code, Codex, Cursor, OpenCode or Antigravity activity → new tokens
   and sessions appear, no duplicates (Codex: after `codex exec`, or any
   turn once the hook is trusted; OpenCode: once a turn ends;
   Antigravity: after a turn's hook fires; Cursor: after an IDE Agent
   response reports the four measured counters).
2. Cursor: repeat response/stop generation ids → one turn; a refused
   upload keeps its original timestamp and retries; no prompt/reply data
   in the journal or payload; reinstall preserves other hooks and one handler.
   Resend the same message ids (a resent history does) →
   `deduped`, totals unchanged; a partial then final entry counts once.
3. Two devices, same account → quota cards show the current window's value,
   not a sum, and a stale post from the other device does not lower it.
4. Server unreachable for a while → offsets do not move, the next refresh
   sends the whole backlog with original times. Killing the hook command
   (its whole process group) does not stop the detached upload.
5. Payload without `rate_limits` → quota card shows "Unavailable".
6. Payload after `resets_at` passed → new snapshot replaces the old window.
7. An event at 23:30 Europe/Paris shows on that local day; "Today" and the
   streak reset at the owner's local midnight.
8. `/demo` shows labeled fictional data, signed in or out; real profiles
   never do (`?demo=1` changes nothing).
9. `/` signed out: "Sign in with GitHub" (or the first-account screen,
   setup code then GitHub); no password field anywhere; signed in:
   redirect to `/u/<github-login>`, with GitHub's name and picture.
   `/settings` and `/admin` signed out: sign-in, then back. A new GitHub
   user gets an account (after the first one) until an admin closes
   sign-up; then new users land on `/?auth_error=closed` and existing ones
   still sign in.
10. `/u/<name>` opens without an account and shows usage only: no devices
   or account sections, for visitors and other accounts alike.
11. `/leaderboard` opens without an account and lists every enabled
    account, idle ones included; disabled ones never listed.
12. A pull request preview (§2): only the PR's participants sign in (the
    first becomes admin, no setup code), anyone else lands on
    `/?auth_error=not_allowed`; a push keeps its data; closing the PR
    removes it.
13. OpenCode 1 and OpenCode 2 show as one tool: same card, totals and
    sessions, and a session migrated to version 2 counts once.

Both OpenCode versions are tested with their real CLI in the Collector CLI
smoke ([CI](ci-and-tests.md)), each with its own pin
(`test/cli-versions.json`: `opencode-ai` and `@opencode/cli`), step and
result, because they load the plugin and store messages differently. For
OpenCode 2 the fake model answers only once the collector run of the plugin's
start ended: the upload must then come from the run at the end of the turn.
The chat uses a server that outlives it, like OpenCode's own background
service: `run --standalone` stops its server with the chat, on Windows before
the plugin can start the collector (the next start sends that message).
The test also checks the CLI's version, its `session_message` row, the
collector's offset for that table and that the log shows no refused plugin.
By hand, with an installed CLI (temporary home, no account):

```bash
npm run build
OPENCODE_CLI=/path/to/opencode node --test --test-name-pattern=OpenCode.v1 test/real-cli-smoke.mjs
OPENCODE2_CLI=/path/to/opencode node --test --test-name-pattern=OpenCode.v2 test/real-cli-smoke.mjs
```

```bash
# manual test example
KEY=<device key>
curl -s localhost:3000/api/ingest/claude-code -H "Authorization: Bearer $KEY" \
  -H 'content-type: application/json' -d '{
  "event_id":"msg_test_1","tool":"claude-code","session_id":"s1",
  "model":"claude-opus-5-5",
  "usage":{"input_tokens":100,"output_tokens":50,
    "cache_creation_input_tokens":10,"cache_read_input_tokens":20},
  "rate_limits":{"five_hour":{"used_percentage":23.5,"resets_at":1999999999}},
  "occurred_at":1750000000}'
curl -s 'localhost:3000/api/u/<you>/stats?days=365' ; echo
curl -s localhost:3000/api/u/<you>/quotas ; echo
```

## 8. Testing with the user (Cloudflare tunnel) — REQUIRED

Quick tunnels are for testing sessions only; the deployed server is
reached through Caddy (§2, Deploy). To try a pull request with Sign in
with GitHub, and no OAuth app to edit, label it `preview` instead (§2,
Pull request previews). After `npm start` works locally:

1. Install `cloudflared` if missing (https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/).
2. Start the tunnel:
   ```bash
   cloudflared tunnel --url http://localhost:3000
   ```
3. Copy the public URL (`https://<random>.trycloudflare.com`).
4. **Send that link to the user for testing** and keep the tunnel running
   while they test. Mention the setup code from the server log if no
   account exists yet, and that `/demo` shows the labeled fictional
   dataset (no account needed).

Sign in with GitHub through a tunnel needs a GitHub OAuth app whose
callback is on that tunnel: keep a separate **dev OAuth app** (never the
production one) and, each time the quick tunnel's address changes, set its
Homepage URL to `https://<random>.trycloudflare.com` and its
Authorization callback URL to
`https://<random>.trycloudflare.com/api/auth/github/callback` (GitHub →
Settings → Developer settings → OAuth Apps). Its id and secret go in the
worktree's `.env` (`GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`); restart
`npm run dev` after editing it. The callback follows the host the browser
used (Vite passes it on), so `PUBLIC_URL` stays unset.
5. Revoke/replace device keys if a test key leaks; never put keys in URLs.

Live review (edits show up instantly for the tester): keep the Node API on
:3000 (collectors post there) and point the tunnel at the Vite dev server
instead, which proxies `/api` (and the install scripts, so the Devices
panel's commands work there) to :3000 and pushes changes over HMR:

```bash
npm run dev                         # API on :3000, restarts on server/ edits
npm run dev:web                     # UI on :5173 with HMR
cloudflared tunnel --url http://localhost:5173
```

`web/vite.config.ts` allows `*.trycloudflare.com` hosts and limits what the
dev server can read to `web/`, `shared/` and `node_modules/`, so `data/`
(the SQLite DB) and `.env` are never served through the tunnel.
