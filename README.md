# Fantasy FRC

Predict FRC match winners and scores, pick the playoff bracket, and track a
shared leaderboard with your team. Guest mode works with no setup; Google
sign-in unlocks synced predictions, teams, and admin tools.

## Quick start (WebManager or any Docker host)

The repo has a `Dockerfile` and `webmanager.json`, so deploying is: add the repo
as an app, open its **Variables** page, and fill in three things.

1. **Google sign-in** (`GOOGLE_CLIENT_ID`) - in
   [Google Cloud Console](https://console.cloud.google.com/apis/credentials) create
   an *OAuth client ID* of type **Web application**. Under **Authorized JavaScript
   origins** add your site's address exactly as people type it (for example
   `https://fantasy.example.com`, no trailing slash). Copy the **Client ID** into
   `GOOGLE_CLIENT_ID`. You do **not** need the client secret.
2. **You as admin** (`GLOBAL_ADMIN_EMAILS`) - the email of the Google account you'll
   sign in with. That account gets an **Admin** tab. The server log lists the admins it
   read (masked, e.g. `f***@gmail.com`) so you can check it matched.
3. **Live data** (`TBA_API_KEY`) - a free key from
   [thebluealliance.com/account](https://www.thebluealliance.com/account).

Open the site, sign in, and check **Admin > Overview**: its setup checklist shows
what's missing and the exact address to authorise in Google's console.

**No Admin tab?** Open the menu at the top right: it shows your role and the email
Google gave the app. If that email isn't the one in `GLOBAL_ADMIN_EMAILS`, either fix
the variable or use the **setup code**: until the site has an admin, the server log
prints `Admin setup code: XXXX-XXXX`. Sign in, open **Profile & team**, expand
"Run this site? Become its admin" and enter it.

### What admins can do

- **Site admins** (Admin tab): edit any player (name, team, team admin, site admin,
  points adjustment per event with a reason, sign them out everywhere, delete them);
  create, rename and delete teams, move people between them, manage invite codes;
  edit or clear anyone's picks for a match and lock a match early or keep it open
  late; read and triage feedback; post a site-wide announcement; feature an event
  that everyone starts on; manage site admins; download a backup and restore one.
- **Team admins** (Admin tab, "My team"): rename the team, share or replace its
  invite link, make or remove team admins, remove members. People stay signed
in for 30 days; signing out revokes their session.

To run it by hand: `docker build -t fantasyfrc . && docker run -p 8080:8080 -e PORT=8080 -e DATA_DIR=/data -v fantasyfrc-data:/data fantasyfrc`.

## Features

- **Match picks**: pick each qualification match's winner and, optionally, the
  winning score. Picks lock 10 minutes before a match starts (checked by the
  server). "Next unpicked" jumps to the next match you still need to pick, and
  "Clear pick" undoes one.
- **Playoff bracket**: pick every double-elimination game; later rounds are worth more.
- **Crowd picks**: once a match locks, see how everyone else picked it.
- **Leaderboards**: per event or for the whole season, for players, your team,
  or teams against each other. Tap a player to see their stats and their picks on
  matches that have locked (never open ones).
- **My Score**: points, rank, accuracy, streaks and your recent results.
- **Teams** with invite links, team admins, and site admins with a full admin console.
- **Guest mode**: play without signing in; picks move to your account when you sign in.
- **Light and dark themes** (follows your device; change it in the page footer).
- **Built to run unattended**:
  - Daily database backups, kept for 14 days.
  - Keeps working through short outages of The Blue Alliance (TBA).
  - Picks save as small changes rather than the whole database.
  - Open tabs are told when a new version is deployed.

## About this project

This is a from-scratch rewrite of the original app, aimed at being simple to
deploy and cheap to maintain in a homelab:

- **Native SQLite** (`better-sqlite3`) instead of a WASM SQLite build - fewer
  moving parts, faster, no `sql.js`.
- **Modular server** (`server/`) - config, db, auth, security, TBA proxy, and
  the state authorization model are each in their own file instead of one
  1,100-line `server.js`.
- **ES module frontend** (`public/js/`) split into `store.js` (state + sync),
  `scoring.js` (pure scoring math, unit-testable), and one file per tab
  (`views/matches.js`, `views/bracket.js`, etc.) instead of one 6,000-line
  `app.js`.
- **One install script** for a Proxmox LXC (or any Debian/Ubuntu box).

## Scoring rules

**Match predictions**
- `+1` for the correct winning alliance
- `+1` if your winner-score guess is within 5 points, `+0.5` if within 25
- Streak bonus: once you get 3 alliance picks in a row correct, each
  additional correct pick in the streak is worth `+0.5` extra

**Playoff bracket** - each correctly picked game is worth points by round:

| Games | Points |
|---|---|
| u1-u4 | 1 |
| l1, l2, u5, u6 | 2 |
| l3, l4 | 3 |
| u7, l5, l6 | 4 |
| f1 | 6 |
| f2 | 7 |
| f3 | 8 |

Finals are best of three: once the same alliance has won Final 1 and Final 2,
Final 3 shows as "Not needed" - it can't be picked and is worth nothing.

Predictions and bracket picks lock 10 minutes before the match starts, or as soon
as The Blue Alliance says it has started; a match with no scheduled time locks once
the match before it has a result. Other players' picks stay hidden until a match
locks (your own are always visible). For
2023+ events, playoff games are picked (and scored) only in the bracket, so the
same game never counts twice. The season leaderboard adds up each event's points.

## Deploying to a Proxmox LXC

1. Create a Debian 12 or Ubuntu 22.04+ LXC (unprivileged is fine), 1 vCPU /
   512MB RAM is plenty.
2. Inside the container:
   ```bash
   apt-get update && apt-get install -y git
   git clone <your-repo-url> fantasyfrc
   cd fantasyfrc
   sudo ./deploy/install.sh
   ```
3. Edit the config it created:
   ```bash
   nano /opt/fantasyfrc/.env
   ```
   Set at minimum:
   - `TBA_API_KEY` - get one free at https://www.thebluealliance.com/account
   - `GOOGLE_CLIENT_ID` - a Google OAuth web client ID (leave blank to run
     guest-only, no sign-in)
   - `GLOBAL_ADMIN_EMAILS` - your email, comma-separated for more than one
4. Start it:
   ```bash
   systemctl start fantasyfrc
   systemctl status fantasyfrc
   ```
5. Visit `http://<container-ip>:3000`.

Optional: put nginx + a real domain + HTTPS in front using
`deploy/nginx.conf.example`, then set `REQUIRE_HTTPS=true` in `.env`.

### Updating later

```bash
cd fantasyfrc
sudo ./deploy/update.sh
```

Pulls latest git, reinstalls dependencies, restarts the service. Your data
(`/opt/fantasyfrc/data/fantasyfrc.db`) and `.env` are left untouched.

### Backing up

The app writes a copy of its database to `DATA_DIR/backups/` once a day
(`fantasyfrc-YYYY-MM-DD.db`) and keeps the last 14 (`BACKUP_KEEP_DAYS` changes
that; `0` turns it off). To restore one, stop the app and copy it over
`fantasyfrc.db`. To take one by hand, just copy the database file:
```bash
cp /opt/fantasyfrc/data/fantasyfrc.db ~/fantasyfrc-backup-$(date +%F).db
```

You can also download a backup (and restore one) from **Admin > Settings > Data**.

### Logs / troubleshooting

```bash
journalctl -u fantasyfrc -f          # live logs
systemctl restart fantasyfrc         # restart
curl http://127.0.0.1:3000/api/runtime-config   # sanity check, no auth needed
```

If the app won't start, check `journalctl -u fantasyfrc -n 50` - the most
common issues are a missing `.env` file or `/opt/fantasyfrc/data` not being
owned by the `fantasyfrc` user (`chown -R fantasyfrc:fantasyfrc /opt/fantasyfrc`).

## Local development

```bash
npm install
cp .env.example .env   # fill in TBA_API_KEY / GOOGLE_CLIENT_ID
npm run dev
npm run check          # syntax-check every server and browser file
npm test               # server tests; no network or credentials needed
npm run test:e2e       # browser tests (needs Playwright; skipped if it isn't installed)
```

GitHub Actions (`.github/workflows/test.yml`) runs all of these, plus a Docker
build and health check, on every pull request and push to `main`.

Serves on `http://127.0.0.1:3000`.

## Releases

Versions (`vMAJOR.MINOR.PATCH`) and GitHub releases are made automatically by
[release-please](https://github.com/googleapis/release-please):

- Start every commit message and PR title with `fix:` (bug fix, bumps PATCH) or
  `feat:` (new feature, bumps MINOR); use `feat!:` or a `BREAKING CHANGE:` footer
  for breaking changes (bumps MAJOR). `docs:`, `chore:`, `refactor:`, `test:`,
  `ci:`, `perf:` and `build:` are allowed too. A check on every PR enforces this.
- Merge PRs with a **merge commit** (not squash), so every commit reaches `main` as written.
- release-please keeps a release PR open with the next version and changelog.
  Merge it when you want to ship: that updates `package.json`, tags `vX.Y.Z` and
  publishes the release.

## Documentation

- [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) - how it's put together: request
  flow, the shared-state data model, the authorization model, and known
  limitations.
- [`docs/API.md`](./docs/API.md) - full REST API reference.
- [`CONTRIBUTING.md`](./CONTRIBUTING.md) - local setup and what to check before a PR.

## Architecture

```
server/
  index.js       - app entrypoint, wires everything together
  config.js      - all env vars in one place
  db.js          - SQLite open/read/write, in-memory copy + change log, corrupt-DB recovery
  backup.js      - daily database backups with retention
  auth.js        - Google ID token verification + requireAuth (cookie or bearer)
  sessions.js    - 30-day sign-in sessions (hashed ids, HttpOnly cookie)
  security.js    - rate limits, CSP headers, same-origin check
  tba.js         - The Blue Alliance proxy (keeps API key server-side)
  routes.js      - all /api/* routes
  state/
    schema.js    - shared-state shape, defaults, validation
    authorize.js - who can write which part of shared state
    locks.js     - server-side prediction locking against live TBA data
    redact.js    - what non-admins (and non-members) must not see
    patch.js     - small writes/reads: only the changed keys travel

test/            - node:test suites; run with `npm test` (no network needed)

public/
  index.html, style.css
  js/
    main.js      - boot sequence, wires up views
    store.js     - client state: guest (localStorage) vs signed-in (synced by patches)
    patch.js     - browser copy of server/state/patch.js
    theme.js     - light/dark theme, applied before the first paint
    api.js       - thin fetch wrapper
    runtime.js   - server config + the event on screen
    scoring.js   - pure scoring, bracket mapping and ranking
    constants.js
    ui.js        - DOM helpers, dialogs, toasts
    views/       - matches, bracket, cards, score, leaderboard, player-card, profile, guest,
                   auth, help, admin (+ admin-players, admin-teams, admin-picks, admin-common)
```

## Client IPs and rate limits

Rate limits count requests per visitor IP (IPv6 per /64 network, since one visitor
can use any address in theirs). The app has to work out that IP from proxy headers:

- **On WebManager behind a Cloudflare tunnel, change nothing.** WebManager sets
  `TRUST_PROXY=true`. Its nginx passes `X-Forwarded-For` on unchanged (it doesn't add
  itself), and Cloudflare appends each visitor's own IP as the last entry. With the
  default `TRUST_PROXY_HOPS=1` the app uses that last entry, so every visitor has their
  own limit, and a visitor can't fake it: anything they send goes before it.
  `TRUST_CLOUDFLARE=true` would give the same answer from `CF-Connecting-IP` and is
  also safe there, because only the tunnel can reach the app - but it isn't needed.
- **Behind your own nginx** (`deploy/nginx.conf.example`): set `TRUST_PROXY=true`.
  Add one to `TRUST_PROXY_HOPS` for each extra proxy that appends to `X-Forwarded-For`.
- **Behind Cloudflare without WebManager**: `TRUST_CLOUDFLARE=true` works, but only if
  the app can't be reached any other way - otherwise anyone could send
  `CF-Connecting-IP` and pick their own limit.
- **Reachable directly** (no proxy): leave all three off.

## Environment variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `TBA_API_KEY` | For live data | - | The Blue Alliance API key |
| `GOOGLE_CLIENT_ID` | For sign-in | - | Google OAuth web client ID |
| `GLOBAL_ADMIN_EMAILS` | No | - | Comma-separated emails bootstrapped as global admin |
| `GLOBAL_ADMIN_IDS` | No | - | Advanced: Google `sub` IDs bootstrapped as global admin (most people just use `GLOBAL_ADMIN_EMAILS`) |
| `HOST` | No | `0.0.0.0` | Bind host |
| `PORT` | No | `3000` | Bind port |
| `FF_DATA_DIR` | No | `./data` | Directory holding `fantasyfrc.db` (self-hosted deploys) |
| `DATA_DIR` | No | - | Same as `FF_DATA_DIR`, takes priority if both are set (used by Docker/WebManager deploys) |
| `REQUIRE_HTTPS` | No | `false` | Reject non-HTTPS requests (except loopback) |
| `TRUST_PROXY` | No | `false` | Only set `true` if a reverse proxy sits in front and sets `X-Forwarded-*` itself - otherwise those headers are client-controlled and this must stay `false`. WebManager sets this to `true` itself, so it isn't one of the app's WebManager settings |
| `TRUST_PROXY_HOPS` | No | `1` | With `TRUST_PROXY`, how many reverse proxies are in front (only the last this many `X-Forwarded-For` hops are trusted) |
| `TRUST_CLOUDFLARE` | No | `false` | Rate limit by Cloudflare's `CF-Connecting-IP` (each visitor's real IP). Only if every request comes through Cloudflare (proxy or tunnel) - otherwise anyone could send that header |
| `SESSION_TTL_DAYS` | No | `30` | How long a sign-in lasts (renewed while in use) |
| `PUBLIC_URL` | No | - | The site's public address; also accepted as a same-origin host (set by WebManager) |
| `BACKUP_KEEP_DAYS` | No | `14` | Daily database backups to keep in `DATA_DIR/backups` (`0` turns them off) |
| `LOCAL_API_ONLY` | No | `false` | Block non-loopback API access. Leave off behind a reverse proxy or in Docker - every request arrives from the proxy, so it would reject them all |

## License

[PolyForm Noncommercial 1.0.0](./LICENSE): free for noncommercial use; selling it
or using it for profit needs written permission from the copyright holder.
