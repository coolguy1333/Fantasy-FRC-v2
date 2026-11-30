const path = require("path");
const express = require("express");
const compression = require("compression");
const config = require("./config");
const apiRoutes = require("./routes");
const { db, peekState } = require("./db");
const { purgeExpiredSessions } = require("./sessions");
const { scheduleBackups } = require("./backup");
const { SETUP_CODE, claimAvailable } = require("./setup");
const { maskEmail } = require("./emails");
const { securityHeaders, enforceTransport, enforceLocalApiOnly } = require("./security");

const app = express();

// "true" would tell Express to trust an unlimited chain of proxies, which
// lets a client bypass IP-based rate limiting by prepending fake hops to
// X-Forwarded-For (see ERR_ERL_PERMISSIVE_TRUST_PROXY). When TRUST_PROXY is on,
// trust exactly the TRUST_PROXY_HOPS proxies in front of the app (default 1).
app.set("trust proxy", config.trustProxy ? config.trustProxyHops : false);
app.disable("x-powered-by");

app.use(compression());
app.use(securityHeaders);
app.use(enforceTransport);

app.use("/api", enforceLocalApiOnly, apiRoutes);

// Deny dotfiles and anything reaching for the data directory.
app.use((req, res, next) => {
  const p = req.path.toLowerCase();
  if (p.split("/").some((seg) => seg.startsWith("."))) return res.status(404).end();
  if (p.startsWith("/data") || p.endsWith(".db")) return res.status(404).end();
  next();
});

app.use(express.static(config.publicDir, { dotfiles: "deny" }));

// SPA fallback - but only for page navigations. A missing script/stylesheet
// should be a 404, not an HTML page that fails with a confusing MIME error.
app.get("*", (req, res) => {
  if (path.extname(req.path)) return res.status(404).end();
  res.sendFile(path.join(config.publicDir, "index.html"));
});

app.use((err, _req, res, next) => {
  if (res.headersSent) return next(err);
  const status = Number(err.status || err.statusCode);
  if (status >= 400 && status < 500) {
    return res.status(status).json({ error: status === 413 ? "payload_too_large" : "bad_request" });
  }
  console.error(err);
  res.status(500).json({ error: "server_error" });
});

const server = app.listen(config.port, config.host, () => {
  console.log(`Fantasy FRC listening on http://${config.host}:${config.port} (v${config.appVersion})`);
  if (!config.googleClientId) console.warn("GOOGLE_CLIENT_ID not set - sign-in disabled.");
  if (!config.tbaApiKey) console.warn("TBA_API_KEY not set - live event data disabled.");
  if (config.bootstrapAdminEmails.length) {
    console.log(`Global admins from GLOBAL_ADMIN_EMAILS: ${config.bootstrapAdminEmails.map(maskEmail).join(", ")}`);
  } else if (config.googleClientId) {
    console.warn("GLOBAL_ADMIN_EMAILS not set - use the setup code below, or set it to your Google email.");
  }
  if (config.googleClientId && claimAvailable(peekState().state)) {
    console.log(`Admin setup code: ${SETUP_CODE} - sign in, open the menu at the top right, choose "Profile & team" and enter it to become a site admin.`);
  }
  if (config.googleClientId) {
    const origin = config.publicUrl || "your site's address";
    console.log(`Google sign-in: add ${origin} under "Authorized JavaScript origins" for this OAuth client.`);
  }
});

purgeExpiredSessions();
setInterval(purgeExpiredSessions, 60 * 60 * 1000).unref();
scheduleBackups();

// Stop cleanly on SIGTERM/SIGINT: stop accepting new connections, close the
// database, then exit - so a host that restarts/redeploys the process
// doesn't kill it mid-write or leave the sqlite file in a bad state.
function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 9000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
