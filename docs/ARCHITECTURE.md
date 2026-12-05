# Architecture

## Overview

Fantasy FRC is a single Node.js process (Express) serving a static frontend
and a small JSON API, backed by one SQLite database holding one shared JSON
document ("shared state"). There's no build step, no ORM, and no separate
frontend framework - the frontend is plain ES modules loaded directly by the
browser.

```
Browser (public/) --fetch--> Express (server/) --better-sqlite3--> fantasyfrc.db
                                    |
                                    +--proxy--> The Blue Alliance API
```

## Why "one shared JSON document" instead of a normal relational schema

The original design goal was a small self-hosted app with almost no admin
burden: one table, one row per "shared-state" document, versioned by an
`updated_at` timestamp. This trades relational integrity for simplicity:

- No migrations to write when a new feature needs a new field - just add a
  key to the JSON shape in `server/state/schema.js`.
- One read (`GET /api/state`) gives the client everything it needs to render
  every tab.
- One write (`PUT /api/state`) replaces the whole document; the server
  diffs old vs. new to figure out what changed and whether the requester was
  allowed to change it (see [Authorization model](#authorization-model)
  below).

The tradeoff: every write ships the *entire* state document, and the server
has to do its own conflict/authorization bookkeeping instead of relying on
row-level SQL permissions. This is fine at "a few hundred players, one
team's homelab" scale; it would not scale to a large multi-tenant SaaS
without redesigning storage.

## Request flow

1. Browser loads `public/index.html`, which loads `public/js/main.js` as an
   ES module.
2. `main.js` calls `GET /api/runtime-config` (no auth) to learn whether
   Google sign-in and TBA are configured.
3. In parallel, `main.js` asks `GET /api/auth/session` whether an earlier visit
   left a session cookie. If so the person is signed in immediately - nothing
   waits for Google's script - and the page shows a neutral state (never the
   signed-out sign-in panel) until that answer arrives. If not, `views/auth.js`
   loads Google Identity Services for the button and One Tap; a successful
   sign-in is exchanged once (`POST /api/auth/verify`) for a 30-day,
   HttpOnly session cookie (see [`docs/API.md`](./API.md#authentication)).
4. Signed-in users pull `GET /api/state` once, then every 30s
   (`POLL_INTERVAL_MS`) - only while the tab is visible, and with
   `?since=<updatedAt>` so an unchanged document costs a few bytes - unless a
   local change hasn't been confirmed saved yet (`store.dirty` - see
   [Sync and offline-safety](#sync-and-offline-safety)).
5. Any UI action that changes shared data (a prediction, a bracket pick, a
   feedback message, a team edit) calls `store.mutate(fn)`, which applies
   `fn` to the in-memory state immediately (so the UI updates instantly),
   then persists it - `PUT /api/state` (with the `updatedAt` it was based on)
   for signed-in users, `localStorage` for guests.
6. TBA match/event data is fetched through `/api/tba/*` proxy routes rather
   than directly from the browser, so the TBA API key never reaches the
   client, and a 15s in-memory cache (`server/tba.js`) keeps a room full of
   players polling the same event from hammering TBA's API.

## Data model

The shared-state document has one flat set of top-level keys ("domains"),
defined in `server/state/schema.js`:

| Domain | Shape | Purpose |
|---|---|---|
| `profiles` | `{ [profileId]: { name, teamNumber } }` | Display name / team number per player |
| `predictionsByProfile` | `{ [profileId]: { [matchKey]: { winner, score } } }` | Match predictions (older picks may also carry `predictedAt`) |
| `bracketPicksByProfile` | `{ [profileId]: { ["<eventKey>:<gameId>"]: "red"\|"blue" } }` | Playoff bracket winner picks, per event |
| `bracketScoreByProfile` | `{ [profileId]: { ["<eventKey>:<gameId>"]: number } }` | Playoff bracket score guesses, per event |
| `eventSummaries` | `{ [profileId]: {} }` | Reserved; nothing writes it yet, so entries have no fields |
| `groups` | `{ [teamId]: { name, createdAt, createdBy } }` | Team records (`createdBy` is set by the server; older teams lack it) |
| `profileTeams` | `{ [profileId]: teamId }` | Which team each player belongs to |
| `teamAdmins` | `{ [teamId]: [profileId, ...] }` | Who administers each team |
| `teamInviteCodes` | `{ [teamId]: "ABCDE" }` | 5-character join codes (secret: only sent to the team's admins and members) |
| `globalAdminIds` / `globalAdminEmails` | `string[]` | Global admins granted through the app (on top of the `.env` bootstrap list) |
| `pointAdjustments` | `{ [profileId]: { [eventKey]: { points, reason } } }` | Admin point corrections per event (a legacy bare number applies to every event) |
| `adminByEvent` | `{ [eventKey]: { locks: { [matchKey]: "open"\|"locked" } } }` | Admin lock overrides: keep a late match open or lock one early. Played matches are always locked |
| `announcement` | `{ text, updatedAt }` | Site-wide message (also served to guests via `/api/runtime-config`) |
| `siteSettings` | `{ featuredEvent }` | Event new visitors start on |
| `profileSetupDone` | `{ [profileId]: boolean }` | Whether the onboarding modal has been completed |
| `showAllEventsInCatalog` | `boolean` | Admin toggle: the event list defaults to "All events" instead of "Within 10 days" (each viewer can also pick "Within 3 days", "Within 10 days" or "All events") |
| `feedback` | `Array<{ profileId, name, contact, message, at }>` | Append-only feedback inbox (admin-only; written via `POST /api/feedback`) |

`profileId` is the Google account's `sub` claim for signed-in users, or the
literal string `"guest"` for guest mode (guests never sync, so there's only
ever one guest "profile" per browser).

## Authorization model

Every `PUT /api/state` is checked in `server/state/authorize.js`. Because
the write is "replace the whole document," authorization works by **diffing**
the incoming document against the current one and asking, for each domain
key that actually changed, "was this user allowed to change *that* key?"

The rules, roughly in the order they're checked (`checkAuthorization`):

1. **Global admins** (bootstrapped via `GLOBAL_ADMIN_EMAILS`/`GLOBAL_ADMIN_IDS`
   in `.env`, or granted later through `globalAdminEmails`/`globalAdminIds`
   in the state itself) can change anything.
2. **Own-profile domains** (`profiles`, `predictionsByProfile`,
   `eventSummaries`, `bracketPicksByProfile`, `bracketScoreByProfile`,
   `profileSetupDone`) - a user may only change the entry keyed by their own
   `profileId`.
3. **Team creation** - the app creates teams with `POST /api/teams`, which makes the
   code on the server. A *new* key across `groups` + `teamAdmins` +
   `teamInviteCodes` in a document write is still allowed (tabs from before that
   endpoint), but only if the write adds the team's `groups` record and the writer
   makes themselves the team's *sole* admin (`isNewTeamCreation` in `authorize.js`),
   at most one per write. Either way
   (`server/teams.js`): a player can make at most 3 teams, the server stamps
   `createdBy`, and any code a player's write adds or changes is replaced with a
   server-made one - so a player can never choose a code, and an error can never
   confirm that a code exists.
4. **Existing team records** - once a team exists, only its listed admins
   (`teamAdmins[teamId]`) may change its `groups`/`teamAdmins`/
   `teamInviteCodes` entries. They may only add admins who are already on the
   team (`profileTeams`), and a player's write never changes a team's `createdBy`.
5. **`profileTeams`** (team membership) - a person may leave their team, or land on
   a team they run (the one they just created). They may **not** join someone
   else's team by writing the document: that goes through `POST /api/teams/join`,
   where the server checks the code. Nobody may set anyone else's membership,
   except that a team admin may *remove* a member of a team they administer.
6. **`feedback`** is append-only: a write may add exactly one new entry, and
   only if that entry's `profileId` matches the requester; existing entries
   must be byte-for-byte unchanged. In practice non-admins never touch it
   through `PUT /api/state` - see "Admin-only data" below.
7. **Everything else** (`globalAdminIds`, `globalAdminEmails`,
   `pointAdjustments`, `adminByEvent`, `showAllEventsInCatalog`, `announcement`,
   `siteSettings`) requires global admin.

Global admin is matched by Google `sub` or by email. Emails are normalized on both
sides (`server/emails.js`: case, Gmail dots and `+tags`, `googlemail.com`, stray
quotes/brackets, any of `, ; space` as separators), so a slightly different spelling
in `GLOBAL_ADMIN_EMAILS` still matches. If the data has no admins at all, the server
prints a one-time setup code (`server/setup.js`) that a signed-in user can redeem
through `POST /api/admin/claim`.

These rules live in `server/state/authorize.js`; `test/api.test.js` exercises
them end to end, including escalation attempts that must be rejected.

On top of the diff-based rules, `PUT /api/state` also:

- **Rejects stale writes.** The body carries the `updatedAt` it was based on;
  if the stored document has moved on, the answer is `409` and the client
  reloads and re-applies its change (see below). Without this a stale copy is
  either refused forever (non-admins) or silently overwrites other people's
  data (admins).
- **Enforces prediction locks** (`server/state/locks.js`). Every changed
  prediction or bracket pick is checked against live TBA data; picks for a
  match that has been played, has started (TBA's `actual_time`), is within 10
  minutes of its start time, or has no time while the match before it has a
  result are refused with `403 prediction_locked`, unless an admin override in
  `adminByEvent` says otherwise ("open" keeps an unstarted match open; "locked"
  closes it early). `previousMatchMap` defines "the match before" (qualifications,
  then each playoff level, by set and match number); the browser has the same rule.
  If TBA is down, the server uses its last good copy of the schedule for up to
  30 minutes (times barely change, so locks still close on schedule); past that
  the write is refused (`503`) rather than guessed. Global admins are exempt.
- **Hides admin-only data** (`server/state/redact.js`). `feedback`,
  `globalAdminIds` and `globalAdminEmails` are returned empty to non-admins, and
  `teamInviteCodes` only holds the codes of teams the caller runs or belongs to.
  On write the server restores the real values before diffing, so a caller's
  copy of something they couldn't see is never trusted. A code clash (only a site
  admin can choose a code) gets a generic `invalid_payload`.
- **Keeps other players' picks private until they lock** (`server/state/visibility.js`).
  Non-admins get their own picks, and others' only on matches that are closed under
  the lock rule above (worked out from TBA data, recomputed at most every 5 seconds;
  events whose matches are all finished are only re-checked every 30 minutes). Each
  answer carries a `lockStamp`; a poll that sends its stamp back gets the picks that
  became visible since. If TBA can't be reached, that event's picks stay hidden.
  A whole-document write from a player gets the hidden picks put back before diffing.
- **Checks shapes and sizes** (`server/state/shape.js`), only for entries the write
  adds or changes (inside a player's picks, only the changed picks), so data saved by
  older versions loads and saves unchanged. Changed entries keep only their known
  fields with the right types (a pick is `{ winner, score }`). One entry may be up to
  200 KB and the whole document 16 MB; anything already larger may shrink, not grow.
  Players' request bodies are limited to 256 KB (site admins: 8 MB, for restores).
- **Caps text sizes** (`validateState` in `schema.js`).

## Sync and offline-safety

**Small writes and reads.** The document is still one JSON object, but it doesn't
travel whole. A save is `PATCH /api/state` with just the changed keys per domain,
and for players' pick maps just the changed picks (`deep`) (`server/state/patch.js`;
`public/js/patch.js` is the browser copy and `test/patch.test.js` keeps them
identical). The server applies the patch to the current document and then runs
exactly the same checks as a whole-document `PUT` (shapes, validation,
authorization, locks); a write that changes nothing makes no new version.
`server/db.js` keeps the parsed document in memory (this process is the only
writer) and a log of recent writes as small diffs (one pick is logged as that
pick; at most 500 writes and 4 MB, and a write whose diff is over 64 KB is logged
as a gap), so a poll with `?since=<version>&delta=1` gets only what changed since
then, redacted for the caller. A version older than the log, from before a
restart or across a gap, or a caller whose admin role changed, gets the whole
document instead. Polls without `v=2` (tabs from before `deep`) get whole entries.

`public/js/store.js` is the client-side state manager. Things worth
understanding if you're touching it:

- **`serverState`**: the document exactly as the server last confirmed it, at
  version `updatedAt`. A save sends `diffState(serverState, state)`; a poll's
  patch is applied to both. The two never share objects, since mutators change
  `state` in place.

- **`dirty` flag**: any local mutation sets `store.dirty = true` until the
  server confirms the write. While dirty, the 30-second poll loop
  (`startPolling`) is a no-op - it will never overwrite `store.state` with
  server data while there's an unconfirmed local change in flight. This
  exists specifically to prevent a failed save (e.g. an expired Google
  token) from silently discarding a player's prediction on the next poll.
- **`pending` mutators and conflicts**: `store.mutate(fn)` also queues `fn`.
  If the server answers `409` (someone else saved first), the store fetches
  just what changed since its version, re-applies the queued mutators on top of it and retries, so a
  busy room never loses or blocks anyone's save. Mutators must therefore only
  depend on the state they are handed.
- **Rejections**: a 4xx that will never succeed (`403` locked/forbidden, `400`,
  `413`) drops the queued change, reloads the real state and shows an
  explanation (`syncError = "rejected"`) instead of retrying forever.
- **Startup**: `store.restoreSession()` signs a returning player in from their
  cookie. If the session is valid but loading the document fails, they stay
  signed in with a "couldn't load - retrying" banner instead of looking signed out.
- **Retry with backoff**: any other failure schedules a retry
  (`_scheduleRetry`), doubling the delay each time up to 60s, and sets
  `store.syncError` to `"session_expired"` (HTTP 401: the session ended, so the
  person is offered a quick sign-in and their queued changes are pushed once
  they are back) or `"save_failed"` so the UI (`main.js`'s
  `renderSyncStatus`) can show a banner instead of failing silently.
- **Rendering while typing**: views re-render on a timer and on every sync;
  `makeGuardedRender` (`ui.js`) holds a render back while a text field in the
  view has focus, so typing a score isn't wiped mid-keystroke.

## Backups and updates

- `server/backup.js` copies the database to `DATA_DIR/backups/fantasyfrc-YYYY-MM-DD.db`
  once a day with SQLite's online backup (safe while running) and keeps the last
  `BACKUP_KEEP_DAYS` (default 14; `0` turns it off).
- The server fingerprints `public/` at startup (`config.buildId`) and sends it as
  `X-App-Build` on every API answer. A tab that loaded an older build shows "A new
  version is available" with a Reload button.

## Known limitations

- **Season standings are worked out in the browser.** The Season view fetches the
  matches of every event this year that anyone picked at (through the TBA proxy,
  four at a time) and adds up each event's points. Fine for a league; a very large
  site would want this computed on the server.
- **One document, one process.** Everything lives in one JSON document in SQLite,
  kept in memory by the single server process. Run one instance per data directory.
- **Guest picks are carried over once.** On first sign-in the app offers to move
  guest picks for matches that are still open at the event on screen; picks for
  other events, or matches that have already locked, stay behind.
- **Bracket mapping assumes TBA's 2023+ numbering** (`sf` sets 1-13, finals as
  `f1m1`-`f1m3`); earlier seasons have no bracket view. `test/bracket-map.test.js`
  pins the browser and server copies of that mapping together.
- **Rate limits are per client IP** as seen through the proxy. If several
  proxies sit in front of the app, only the last hop is trusted
  (`trust proxy` = 1), so everyone behind an outer proxy shares one budget.

## Frontend structure

Plain ES modules, no build step (`public/js/`):

- `main.js` boots: session check, runtime config, then each view.
- `store.js` (synced state + save queue), `api.js`, `runtime.js` (server config and
  the event on screen, so Score and Leaderboard update the moment one is chosen).
- `scoring.js` - pure scoring, the bracket mapping and ranking (no DOM).
- `ui.js` - DOM helper (`el` never interprets HTML), accessible dialogs
  (`showModal`, `confirmDialog`), toasts, `makeGuardedRender`.
- `views/` - `matches.js` (event picker, match list, tab state), `bracket.js`,
  `cards.js` (the shared pick card), `score.js`, `leaderboard.js`, `profile.js`
  (profile, teams, invite links, setup-code claim), `guest.js`, `auth.js`, `help.js`.
- Admin console: `admin.js` (shell, Overview, Feedback, Settings), `admin-players.js`,
  `admin-teams.js` (`teamManager`, shared by site admins and team admins),
  `admin-picks.js` (pick editing, lock overrides), `admin-common.js` (helpers).

Rules of thumb: build DOM with `el()`/`fill()` (never `innerHTML`); don't pass
`null` to `replaceChildren` (it prints "null" - use `fill`); anything with a text
field renders through `makeGuardedRender`.

## Testing

`npm test` runs the `node:test` suites in `test/`. They start the real server
in a child process with Google token verification and The Blue Alliance
stubbed out (`test/helpers/stub-external.js`, which also serves demo events shaped
like TBA's real data), so they need no network or credentials. If you change
`server/state/authorize.js` or `locks.js`, add a case for it in `test/api.test.js` -
including one that should be rejected.

`npm run test:e2e` (optional, needs Playwright) drives the real UI in headless
Chromium: guest and signed-in flows, sessions surviving a refresh, conflicts,
teams and invite links, the admin panel, and the bracket.
