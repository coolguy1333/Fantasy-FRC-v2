# Contributing

This is a small homelab project, so the bar here is "keep it simple and
keep it working," not enterprise process.

## Local setup

```bash
npm install
cp .env.example .env   # fill in TBA_API_KEY / GOOGLE_CLIENT_ID if you have them
npm run dev
```

Serves on `http://127.0.0.1:3000`. No build step - the frontend is plain ES
modules loaded directly by the browser, so editing a file under `public/js`
and reloading is the whole feedback loop.

## Project layout

See [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) for how the pieces fit
together, and [`docs/API.md`](./docs/API.md) for the REST API.

## Before opening a PR

- **Run `npm run check` and `npm test`** (CI runs both, plus the browser tests and a
  Docker build, on every PR). If you touched `server/state/authorize.js` or
  `locks.js` - the access-control model - add a case to `test/api.test.js`
  covering your change, including at least one that *should* be rejected.
- **If you touched anything in `public/`**: don't add `onclick=`/`onsubmit=`
  or other inline event-handler attributes to `index.html` - the CSP
  (`server/security.js`) blocks inline script by design. Wire new
  interactivity with `addEventListener` from a `.js` file instead, following
  the pattern in `public/js/main.js`.
- **If you touched what a write may contain** (`server/state/shape.js`, `teams.js`) or
  who sees what (`server/state/visibility.js`, `redact.js`): add a case to
  `test/hardening.test.js` - including one that must be refused - and remember
  that only *changed* entries are checked, so old saved data must keep loading.
- **If you touched `server/state/patch.js` or `public/js/patch.js`**: change both
  the same way - `test/patch.test.js` fails if the browser and server describe a
  change differently.
- **If you touched `public/js/store.js`**: be careful around the `dirty`
  flag, `serverState` (the last copy the server confirmed - saves send only the
  difference from it) and polling - it exists specifically to stop a failed/expired save
  from being silently overwritten by the next poll. See
  [`docs/ARCHITECTURE.md#sync-and-offline-safety`](./docs/ARCHITECTURE.md#sync-and-offline-safety).
- Run the app locally and click through the flow you changed. `npm run test:e2e`
  drives the real app in headless Chromium (Google and TBA stubbed) and is worth
  running after touching `public/`; it needs Playwright, which isn't an app
  dependency (`npm i -D playwright && npx playwright install chromium`, or set
  `CHROMIUM_PATH`). `test/e2e/rig.js` also seeds a small demo league, handy for
  taking screenshots on desktop and phone-sized viewports - look at your change, don't
  just trust the tests (rendering it is how "null" text and buried buttons were found).
- If a view has text inputs, render through `makeGuardedRender` (`ui.js`) so a
  timer or sync doesn't wipe what someone is typing.

## Reporting bugs / security issues

Since this is typically self-hosted for a single team, just open a GitHub
issue. If you find something that could let one user read or write another
user's data, please still open an issue - there's no dedicated security
contact for a project this size, but it will get looked at.
