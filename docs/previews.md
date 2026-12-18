# Pull request previews

[Project guide](../AGENTS.md) · Section numbers refer to the guide.

### Pull request previews

A pull request labeled `preview` runs at
`https://pr-<N>.ai-preview.example` on the production server, once a
maintainer approves the run: its own compose project (`ai-activity-pr-<N>`)
and database (empty at first: a migration is tested on an empty one,
production is never copied), where only the PR's participants can sign in
(`ALLOWED_GITHUB_LOGINS`: its author, assignees, requested reviewers,
reviewers with write access, and the repository's owner; the first to sign
in becomes the admin). Several run at once; a push updates the PR's preview
(same data, new image). Branches of this repository go through
`.github/workflows/preview.yml`, forks through `preview-fork.yml` (same
deployments, stricter trigger: see below).

Every preview page shows "Preview build · May include fictional data" in the header. Nothing is
seeded on sign-in. After the first participant becomes admin, the preview-only
admin panel can generate or replace fictional activity on the signed-in admin's
account from validated JSON (days, events per day, tools, models and token
counts). Events use a device named `preview`, and regenerating replaces only
that device's events, leaving measured events intact. The generated dataset is
shared across the preview: generating as another admin moves it to that admin's
profile. The global preview banner identifies pages that may contain fictional
activity; profiles and leaderboard entries do not calculate per-account sample
markers. Generated activity contributes to preview-only leaderboard totals. Production has no seed
controls or sample data. This preview seed is distinct from the browser-only
`/demo` dataset.
Until the root-installed preview Compose file is reinstalled, the app also
recognizes the existing preview configuration (its `pr-<N>` public URL,
preview proxy subnet and sign-in allowlist) without `PREVIEW_MODE`.

`ai-preview.example` stands for a **separate registrable domain**, never a
subdomain of production's: a subdomain can set cookies for its parent
(cookie tossing), so PR code there could sign visitors in to another
account on production (why GitHub Pages lives on `github.io`).

```
https://pr-123.ai-preview.example
  DNS: *.ai-preview.example → the server (one record)
  Caddy: wildcard certificate (DNS-01); Host ^(pr-[0-9]+)\.ai-preview\.example$ → pr-123:3000
  Docker DNS on the ai-activity-preview network: pr-123 → project ai-activity-pr-123
```

- `.github/workflows/preview.yml` (same-repo branches) and `preview-fork.yml`
  (forks), when the label is added, or on a push or
  a reopen with it: builds the PR's head commit like production
  (`image.yml`) into its own package,
  `ghcr.io/louismoretti/ai-activity-preview:<commit>` (never production's,
  never `:latest`), reads who takes part in the PR, then SSHes
  `up <pr> <commit> <logins>` in the `preview` environment, whose URL shows
  as "View deployment" on the PR. Closed, merged or unlabeled: `down <pr>`.
  One run per PR at a time: a newer one cancels an older one, waiting for
  approval or not (runs that change nothing, e.g. another label, cancel
  nothing). Daily, it deletes preview images older than 30 days.
- The label is a convenience, not access control: a `pull_request` run uses
  the PR branch's copy of the workflow, which can drop the check or send
  the secrets elsewhere. The gate is the `preview` environment's required
  reviewers: GitHub holds the key until a maintainer approves the run (for
  `down` too; unapproved, `gc` removes the preview). Approve after reading
  the PR: its code, Dockerfile and workflow run with that key. Fork pull
  requests go through `.github/workflows/preview-fork.yml` instead: the
  single sanctioned exception to the rule below. `pull_request_target`
  there always runs the base branch's copy of the file (never the fork's);
  the image build opts in to checking out the fork's commit
  (`allow-unsafe-pr-checkout`, only when a fork repo is passed) and runs
  before any approval with `GITHUB_TOKEN` (contents:read, packages:write)
  present for the GHCR push — accepted risk: the token cannot reach the
  server or its secrets, the package is preview-only, and deploying the
  built image still waits for the `preview` environment's approval. Never
  `pull_request_target` anywhere else, never `issue_comment` checking out
  PR code: both run PR code with secrets.
- `deploy/ai-activity-preview` (installed as root, run by the forced command
  of a second key, never the production one) takes `up` and `down` over
  SSH, checked; `gc` only from cron or by hand. `up` refuses a new preview
  beyond `PREVIEW_MAX` or while Docker's disk has less than
  `PREVIEW_MIN_FREE_GB` free, pulls the image, writes `pr-<N>/.env`, runs
  `docker compose up --wait` (on failure, the app's logs, never a setup
  code: the job log is public), then removes the PR's previous image.
  A failed first start is removed immediately; a failed update keeps its data.
  Pulls retry three times before changing any preview state. `down` uses the
  same compose file and settings as `up`, removing its data, image and `pr-<N>/`. `gc`
  removes previews not deployed for `PREVIEW_DAYS` and, while the disk is
  low, removes unused images from the preview repository only, checks free
  space again and stops every preview if still low (data kept). Production
  rollback images are never pruned. `up`/`down` wait at most 120 seconds for
  the deployment lock; a busy cron `gc` exits immediately.
- `deploy/compose.preview.yaml` (installed as root too; `compose.yaml`
  cannot serve, its project name, network and alias are production's): the
  app alone, no published port, on the external `ai-activity-preview`
  network as `pr-<N>`; `TRUST_PROXY` that subnet, `PUBLIC_URL` its own
  address (so its own OAuth callback), the dev OAuth app; `read_only` (the
  app writes only to `/data`, SQLite's temporary files to a `/tmp` tmpfs),
  `cap_drop: [ALL]`, `no-new-privileges`, 512 MB (384 MB Node heap), 1 CPU, 128 processes,
  rotated logs. CI starts it this way.
- Preview data uses bind directories on a dedicated ext4 filesystem, capped
  at **3 GiB total**, preallocated during setup below. `up` refuses a missing,
  oversized or shared Docker filesystem, and images declaring writable
  volumes other than `/data`. Filling the preview filesystem affects other
  previews, but cannot grow into production's disk space. Data survives
  updates and reboots; `down` erases that preview's directory. Old previews
  using Docker volumes must be removed before installing this version.
- Previews never join `ai-activity-proxy` (production trusts every address
  there). The IPv4-only network uses `172.29.95.0/24`, bridge `ai-preview`,
  and allocates previews only from `172.29.95.128/25`. Caddy must join with
  the reserved static address `172.29.95.2`; that source is exempted so
  Caddy can initiate connections to previews. No other container may use it.
  Before each `up`, the root-owned `ai-activity-preview-firewall` installs
  rules in INPUT and DOCKER-USER: previews cannot initiate connections to
  host addresses, private networks, link-local/cloud metadata addresses or
  other containers; replies to Caddy's inbound connections and public
  internet access for GitHub OAuth still work. Docker's **iptables backend**
  and `net.bridge.bridge-nf-call-iptables=1` are required; unsupported setups
  fail closed. IPv6 is disabled in each preview container as well.
  Previews do not restart automatically: after a host/Docker reboot, rerun
  `up` to recheck the mount and restore the firewall first. Do not manually
  start them or remove firewall rules while they run. Caddy's
  `trusted_proxies` must not cover the preview subnet (e.g. `private_ranges`).
- Preview usage pages (`/api/u/*`, `/api/profiles`, `/leaderboard`, `/demo`)
  remain public; use throwaway data. The login allowlist is checked against
  the last GitHub login seen at sign-in; a GitHub rename is discovered at
  the next sign-in. Listed new accounts still obey the admin's sign-up
  switch. Setup codes are unused under the allowlist; revoked sessions are
  rejected immediately, with their rows retained until normal expiry.
- Shell settings use unquoted `KEY=value` lines (no inline comments).
  `PREVIEW_MAX` and `PREVIEW_DAYS` are 1..9999; `PREVIEW_MIN_FREE_GB` is
  0..999999 (0 explicitly disables the free-space threshold, not the storage
  bound). The SSH command accepts at most 50 logins; the server's general
  allowlist has no count cap. Both accept `GITHUB_LOGIN`'s 1..39 ASCII
  letters/digits/hyphens, including historical GitHub logins.
- PR code runs on production's machine (the usual practice is another
  one): the separate domain and network, the hardening and limits, files
  out of the PR's reach and a maintainer approving every run are what keep
  it from production.

Setup, once:

1. The production OAuth app: turn **wildcard matching** off (apps with a
   single callback from before 2026-08-03 have it on; production needs
   none).
2. Buy the preview domain and put its zone on Cloudflare (Caddy's DNS
   token must cover both zones). DNS: `*.ai-preview.example` → the server,
   **DNS only** (grey cloud). If production is proxied by Cloudflare to
   hide the server's address, this record reveals it: proxy it too
   (Universal SSL covers `*.ai-preview.example`; Caddy then needs
   Cloudflare's ranges in `trusted_proxies`), or host previews elsewhere.
3. A **dev OAuth app**, never the production one: homepage
   `https://ai-preview.example`, callback
   `https://ai-preview.example/api/auth/github/callback`, wildcard matching
   on, so `https://pr-123.ai-preview.example/api/auth/github/callback` is
   accepted. Nothing but previews may ever run under this domain: any host
   there can receive this app's codes. PR code can read its secret. Try it
   once with a sign-in.
4. The server (same `deploy` user, a second key):
   ```bash
   sudo docker network create ai-activity-preview --subnet 172.29.95.0/24 --gateway 172.29.95.1 \
     --ip-range 172.29.95.128/25 --opt com.docker.network.bridge.name=ai-preview
   # Dedicated, bounded storage. Run ONCE, on a non-CoW filesystem with at
   # least 3 GiB + the production reserve free. Never truncate an existing image.
   sudo install -d -m 755 /srv/ai-activity-preview-data
   sudo fallocate -l 3G /srv/ai-activity-preview-data.img
   sudo chmod 600 /srv/ai-activity-preview-data.img
   sudo mkfs.ext4 -E nodiscard -m 0 /srv/ai-activity-preview-data.img
   # Add to /etc/fstab (no nofail: a missing mount must be investigated):
   # /srv/ai-activity-preview-data.img /srv/ai-activity-preview-data ext4 loop,nodev,nosuid,noexec 0 0
   sudo mount /srv/ai-activity-preview-data
   sudo chown deploy:deploy /srv/ai-activity-preview-data
   sudo chmod 700 /srv/ai-activity-preview-data
   sudo install -o root -g root -m 755 /srv/ai-activity/deploy/ai-activity-preview-firewall /usr/local/bin/
   # /etc/sudoers.d/ai-activity-preview (root-owned, 0440; validate with visudo):
   # deploy ALL=(root) NOPASSWD: /usr/local/bin/ai-activity-preview-firewall ""
   # Persist br_netfilter via /etc/modules-load.d/ and
   # net.bridge.bridge-nf-call-iptables=1 via /etc/sysctl.d/.
   sudo modprobe br_netfilter
   sudo sysctl -w net.bridge.bridge-nf-call-iptables=1
   sudo install -d -o deploy -g deploy -m 700 /srv/ai-activity-previews
   # Outside any checkout, owned by root; install again after they change.
   sudo install -o root -g root -m 644 /srv/ai-activity/deploy/compose.preview.yaml /srv/ai-activity-previews/
   sudo install -o root -g root -m 755 /srv/ai-activity/deploy/ai-activity-preview /usr/local/bin/
   sudo -u deploy install -m 600 /dev/null /srv/ai-activity-previews/.env
   #   PREVIEW_DOMAIN=ai-preview.example, GITHUB_CLIENT_ID=…, GITHUB_CLIENT_SECRET=… (the dev app)
   #   optional: PREVIEW_MAX=3, PREVIEW_DAYS=1, PREVIEW_MIN_FREE_GB=10
   echo '*/10 * * * * deploy /usr/local/bin/ai-activity-preview gc 2>&1 | logger -t ai-activity-preview' \
     | sudo tee /etc/cron.d/ai-activity-preview
   ssh-keygen -t ed25519 -N '' -C github-preview -f preview_key   # on your machine
   # /home/deploy/.ssh/authorized_keys, a second line:
   restrict,command="/usr/local/bin/ai-activity-preview" ssh-ed25519 AAAA… github-preview
   ```
5. Caddy joins `ai-activity-preview` with a reserved static address (no
   Docker socket). Keep its other networks:
   ```yaml
   services:
     caddy:
       networks:
         default: {}
         ai-activity-proxy: {}
         ai-activity-preview:
           ipv4_address: 172.29.95.2
   networks:
     ai-activity-preview:
       external: true
   ```
   Its Caddyfile gets:
   ```
   *.ai-preview.example {
       tls {
           dns cloudflare {env.CF_API_TOKEN}
       }
       @pr header_regexp pr Host ^(pr-[0-9]+)\.ai-preview\.example$
       handle @pr {
           reverse_proxy {re.pr.1}:3000
       }
       handle {
           respond 404
       }
   }
   ```
   Nothing is configured per PR: Docker's DNS resolves `pr-<N>` at request
   time, and a PR without a preview answers 502. The regex is required:
   with a plain `{labels.2}`, `ai-activity.ai-preview.example` would reach
   production (Caddy is on `ai-activity-proxy` too).
6. GitHub: a `preview` label; Settings → Environments → `preview`: required
   reviewers (leave "Prevent self-review" off to approve your own PRs), no
   branch restriction (PR branches deploy there), secret `PREVIEW_SSH_KEY`,
   variables `DEPLOY_HOST`, `DEPLOY_KNOWN_HOSTS` (optional `DEPLOY_USER`,
   `DEPLOY_PORT`) as in `production`, or once at the repository level.
   After the first preview, the `ai-activity-preview` package: public (or
   `docker login ghcr.io` as `deploy`, as for production), and Manage
   Actions access → this repository as Admin, for the daily cleanup.

On the server: `docker compose ls -a --filter name=ai-activity-pr-` lists
the previews, `docker logs ai-activity-pr-<N>-app-1` shows one's log, and
`sudo -u deploy ai-activity-preview down <N>` removes one by hand. Reinstall both root-owned scripts and the compose file
after changing them. The firewall helper accepts no arguments.
