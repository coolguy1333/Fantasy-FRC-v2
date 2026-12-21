// The site owner can always become an admin, even if GLOBAL_ADMIN_EMAILS is
// missing or mistyped: at startup the server prints a one-time setup code to its
// own log, which only the owner can read. Entering it in the app (profile menu)
// makes the signed-in account a global admin. It only works while nobody has been
// made an admin from inside the app, and a new code is generated on every start.

const crypto = require("crypto");
const config = require("./config");
const { listAccounts } = require("./sessions");
const { normalizeEmail } = require("./emails");

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const raw = Array.from(crypto.randomBytes(8), (b) => ALPHABET[b % ALPHABET.length]).join("");
const SETUP_CODE = `${raw.slice(0, 4)}-${raw.slice(4)}`;

// Only while the site has no working admin: none stored in the data, and nobody
// named in GLOBAL_ADMIN_EMAILS / GLOBAL_ADMIN_IDS is signed in. (A mistyped
// GLOBAL_ADMIN_EMAILS matches nobody, so the code still rescues that owner; once
// the real admin has signed in the code is spent.) After too many wrong codes the
// claim closes until the next restart, which makes a new code.
const MAX_FAILED_CLAIMS = 30;
let failedClaims = 0;

function bootstrapAdminSignedIn() {
  if (!config.bootstrapAdminEmails.length && !config.bootstrapAdminIds.length) return false;
  return listAccounts().some((a) => config.bootstrapAdminIds.includes(a.sub) || config.bootstrapAdminEmails.includes(normalizeEmail(a.email)));
}

const claimAvailable = (state) =>
  failedClaims < MAX_FAILED_CLAIMS && !(state.globalAdminEmails?.length || state.globalAdminIds?.length) && !bootstrapAdminSignedIn();

function checkSetupCode(input) {
  const given = Buffer.from(String(input || "").toUpperCase().replace(/[^A-Z0-9]/g, ""));
  const expected = Buffer.from(raw);
  const ok = given.length === expected.length && crypto.timingSafeEqual(given, expected);
  if (!ok) failedClaims += 1;
  return ok;
}

module.exports = { SETUP_CODE, claimAvailable, checkSetupCode };
