# Local development

[Project guide](../AGENTS.md) · Section numbers refer to the guide.

## 2. Quick start

```bash
npm install
cp .env.example .env        # set PORT, DB_PATH, BACKUP_DIR, GITHUB_* (loaded by
                            # npm start/dev/backup/restore; real env vars win)
npm run build               # the UI, served from web/dist
npm start                   # http://localhost:3000
```

Viewer accounts sign in with GitHub only (issue #127): no passwords. Set
up a GitHub OAuth app first (github.com/settings/developers → OAuth Apps →
New OAuth App): homepage URL = the public address, **Authorization
callback URL = `<public address>/api/auth/github/callback`**. Put its
client id and a client secret in `.env` (`GITHUB_CLIENT_ID`,
`GITHUB_CLIENT_SECRET`; never in the repo), and `PUBLIC_URL` if the
address the browser uses is not what reaches the server (unset: the
request's host, through Caddy or the tunnel). No scope is asked for: the
server only reads the public profile (numeric id, login, name, picture),
never an email, and drops the token at once.

Nothing is viewable until the first account exists; it is an admin.
Create it in the browser: type the one-time **setup code** the server
prints at start (new on every start, only while no account exists), then
sign in with GitHub. After that, sign-up is open: any GitHub user who
signs in gets an account (5 new accounts per client per hour), until an
admin turns account creation off in the admin panel (existing accounts
still sign in). Everything happens on the site: accounts are only ever
created by signing in with GitHub, device keys only in Settings →
Devices (copyable again there). There is no account or key CLI.

`ALLOWED_GITHUB_LOGINS` (comma-separated logins; unset: anyone) limits
sign-in to those GitHub accounts: anyone else gets `not_allowed`, and a
login taken off the list is signed out. With a list there is no setup
code: the first of them to sign in becomes the admin. Pull request
previews set it to the PR's participants.

Username = the GitHub login, name and picture = GitHub's, updated at each
sign-in (a login rename moves `/u/<login>`; the account, keyed by the
GitHub numeric id, keeps its data).

Health check: `GET /api/health` → `{"ok":true}`.

Web client (Svelte 5 + Vite, in `web/`):

```bash
npm run dev                 # API server on :3000 (watch mode; restart
                            # it after editing .env)
npm run dev:web             # UI with HMR on :5173, proxies /api and
                            # /install.{sh,ps1} → :3000
npm run build               # → web/dist (the default STATIC_DIR)
```
