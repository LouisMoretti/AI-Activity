# Deployment

[Project guide](../AGENTS.md) · Section numbers refer to the guide.

### Deploy (Docker + Caddy)

Production runs in Docker behind the server's own **Caddy** container
(reverse proxy, automatic HTTPS), which this repo does not ship.
`compose.yaml` has two services: `app` (the server; no published port) and
`backup` (the same image, `npm run backup` every day into the `data`
volume). It creates the `ai-activity-proxy` network (`PROXY_SUBNET`,
default `172.29.94.0/24`), where the app answers as `ai-activity`; Caddy
joins it. Start this stack first: it creates the network.

```yaml
# Caddy's compose file: add the network to the caddy service
services:
  caddy:
    networks: [default, ai-activity-proxy]   # keep its existing networks
networks:
  ai-activity-proxy:
    external: true
```

```
# Caddy's Caddyfile (DNS A/AAAA record → this server), then reload Caddy
ai.example.com {
	encode zstd gzip
	reverse_proxy ai-activity:3000
}
```

```bash
docker compose up -d --build       # build, start, restart on crash/reboot
docker compose logs app            # setup code for the first account
docker compose exec app node scripts/backup.ts
git pull && docker compose up -d --build                  # upgrade by hand
```

Upgrades are normally deployed from GitHub (Continuous deployment below).

- The image (`Dockerfile`) is `node:24-slim`, pinned by digest (glibc:
  `better-sqlite3` ships N-API prebuilt binaries for amd64 and arm64 in
  its package, so nothing compiles and no toolchain is installed), runs as
  `node`, has a `HEALTHCHECK` on `/api/health`, and `npm ci` runs inside it (never copy
  the host's `node_modules`).
  Install scripts run only for dependencies listed in `package.json`'s
  `allowScripts` (`strict-allow-scripts` in `.npmrc`, npm >= 11.16): any
  other one fails `npm ci`. `better-sqlite3` and `fsevents` are denied
  (`false`: their binaries are in the package, and npm would otherwise
  compile `better-sqlite3`, npm/cli#9837). A new dependency with one:
  review it, then list it there (`true` runs it).
- Data lives in the `data` volume mounted on `/data` (`DB_PATH=/data/dashboard.db`,
  `BACKUP_DIR=/data/backups`): mount the directory, never the database file
  alone (its `-wal` / `-shm` sit next to it). `docker stop` sends SIGTERM:
  the server closes SQLite, which checkpoints the WAL.
- Client addresses: Caddy sets `X-Forwarded-For` to the client's address
  (it replaces what the client sent, unless Caddy's `trusted_proxies` says
  otherwise), and the app trusts it only from `TRUST_PROXY`, the whole
  `ai-activity-proxy` subnet. So nothing but Caddy and the app may join
  that network: any other container on it could forge client addresses.
  Change `PROXY_SUBNET` if the range is taken. Without it every visitor
  would look like one client to the setup-code throttle and the sign-up cap.
  IPv6 visitors may all reach Caddy as one address, depending on how
  Caddy's own network and the host's Docker are set up (issue #102).
- Restore: `docker compose stop app backup`, then
  `docker compose run --rm --no-deps app node scripts/restore.ts /data/backups/<file>`,
  then `docker compose start app backup`.
- Sign in with GitHub needs a production OAuth app (callback
  `https://ai.example.com/api/auth/github/callback`) and its
  `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` in the server's `.env`
  **before** a version with it is deployed: without them nobody can sign
  in. Deploying it (migration 5) deletes every account and all measured
  data (kept in the backup made before the upgrade, `-pre-v<N>` with N the
  version it reached: `-pre-v7` from a v4 database to this code, §4):
  everyone signs in with GitHub again,
  makes a new device key in Settings and reinstalls the collectors, which
  send their whole local history again. To go back, in this order: deploy
  the older commit (`ALLOW_OLDER=1 ai-activity-deploy <commit>`), stop the
  app, restore that `-pre-v<N>` backup, start it. Restoring it under this
  code would only run migration 5 again and empty it once more.
- Before going live: revoke and reissue every device key used through
  quick tunnels, then point the collectors (Claude Code hooks and
  statusLine, Codex hook, OpenCode plugin) at the new URL.
- Security headers come from the app (`server/lib/headers.ts`), not Caddy:
  `nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY` and a
  `Permissions-Policy` on every response, and HSTS
  (`max-age=31536000`, no `includeSubDomains`: other hosts under the parent
  domain are not ours) only when the request is HTTPS by the Secure-cookie
  check (§6), so plain HTTP in dev never pins a host. HTML responses also
  get a strict `Content-Security-Policy`: scripts, styles, fonts and fetches
  from the site only (no inline script or `style` attribute: Svelte sets
  styles through the CSSOM), images from the site, `data:` (the favicon)
  and the avatar hosts (`AVATAR_HOSTS`, `server/lib/avatar.ts`), never
  framed (`frame-ancestors 'none'`). A new external resource must be added
  there. In dev, Vite serves the page itself, so HMR is not affected (nor
  is the CSP enforced: `test/api.test.js` checks `web/dist` has no inline
  script, `<style>` or `style=""`). Gravatar's `d` default is dropped from
  pictures (it redirects off the list). Do not add them in Caddy too.
- Caching (`server/app.ts`): `web/dist/assets/*` (Vite's content-hashed
  bundles and fonts) is `public, max-age=31536000, immutable`; every other
  static file, `index.html` and the SPA fallback are `no-cache`, so a
  deploy shows up at once; `/api` and the install scripts are `no-store`.
  Only content-hashed files may go under `assets/`.
- Logs rotate (`x-logging` in `compose.yaml`: 3 × 10 MB per container);
  Docker keeps them forever otherwise.

### Continuous deployment (GHCR + SSH)

Once CI passes on a push to main, `.github/workflows/deploy.yml` builds the
image on native amd64 and arm64 runners (`image.yml`, shared with pull
request previews), publishes it as
`ghcr.io/louismoretti/ai-activity:<commit>` (and `:latest`), then connects
over SSH and runs `deploy/ai-activity-deploy <commit>` on the server. It can
also be run by hand (Actions → Deploy → Run workflow, on main). The server
never builds: it pulls the tested image.

The deploy script: checks the commit is on `origin/main` and not older than
the one deployed (a slow run never undoes a newer deploy), pulls the image
(a missing one changes nothing), checks the commit out so `compose.yaml`
matches it, writes `APP_IMAGE=<image>:<commit>` into `.env` (so manual
`docker compose` commands use it too), runs
`docker compose up -d --wait` (non-zero and the app's logs if it does not
become healthy), then removes this app's older images. Volumes are never
touched. Migrations run at start and back the database up first (§4).

Server setup, once (Docker Compose ≥ 2.20 for `--wait-timeout`):

```bash
sudo useradd -m -s /bin/bash deploy && sudo usermod -aG docker deploy
sudo mkdir /srv/ai-activity && sudo chown deploy: /srv/ai-activity
sudo -u deploy git clone https://github.com/LouisMoretti/AI-Activity /srv/ai-activity
sudo -u deploy install -m 600 /dev/null /srv/ai-activity/.env   # GITHUB_CLIENT_ID/SECRET, PROXY_SUBNET=… if needed
# Outside the checkout, owned by root: a commit cannot change what the key runs.
sudo install -o root -g root -m 755 /srv/ai-activity/deploy/ai-activity-deploy /usr/local/bin/
ssh-keygen -t ed25519 -N '' -C github-deploy -f deploy_key    # on your machine
# /home/deploy/.ssh/authorized_keys (dir 700, file 600, owned by deploy):
restrict,command="/usr/local/bin/ai-activity-deploy" ssh-ed25519 AAAA… github-deploy
ssh-keyscan -p 22 ai.example.com      # from a trusted network; check the fingerprint
```

GitHub, Settings → Environments → `production`: deployment branches
limited to `main` (reviewers optional); secret `DEPLOY_SSH_KEY` (the private
key); variables `DEPLOY_HOST`, `DEPLOY_KNOWN_HOSTS` (the `ssh-keyscan`
lines), optional `DEPLOY_USER` (default `deploy`) and `DEPLOY_PORT`
(default 22). After the first publish, make the GHCR package public
(Package settings → Change visibility; it holds no secret), or run
`docker login ghcr.io` as `deploy` with a `read:packages` token: the
first deploy fails on the pull until then, re-run it. Once it has run (it
creates `ai-activity-proxy`), add the network and the site to Caddy (above).

- The key's forced command ignores what the client asks for except the
  commit id (40 hex characters), and `restrict` turns off shells, PTYs and
  forwarding. `deploy` is in the `docker` group, which is root-equivalent:
  that forced command is what keeps a leaked key from being a root shell.
- Workflows of pull requests and forks never get the environment's
  secrets; `deploy.yml` only deploys green pushes to main of this repo.
- After changing `deploy/ai-activity-deploy`, install it again (the
  `install` line above): the server never runs it from the checkout.
- Roll back on the server: `ALLOW_OLDER=1 ai-activity-deploy <commit>`
  (commits with this deploy setup only), restoring the `-pre-v<N>` backup
  first if the newer version migrated the database (§4). Main's next push
  deploys forward again.
- Manual upgrade without GitHub: `git pull && docker compose up -d --build`
  with `APP_IMAGE` removed from `.env`.
