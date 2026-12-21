const test = require("node:test");
const assert = require("node:assert/strict");
const { startServer, token } = require("./helpers/server");

// No GLOBAL_ADMIN_EMAILS at all: the owner uses the code printed in the server log.
test("the setup code from the log makes the owner an admin, once", async () => {
  const s = await startServer({ GLOBAL_ADMIN_EMAILS: "" });
  try {
    const code = (await s.waitForLog(/Admin setup code: ([A-Z0-9]{4}-[A-Z0-9]{4})/))[1];
    assert.ok(code, "setup code is printed at startup");
    const owner = token("owner");
    assert.equal((await s.call("GET", "/api/runtime-config")).json.adminClaimAvailable, true);
    assert.equal((await s.call("POST", "/api/admin/claim", { body: { code } })).status, 401);
    assert.equal((await s.call("POST", "/api/admin/claim", { tok: owner, body: { code: "AAAA-AAAA" } })).status, 403);
    // Spaces, lower case and a missing dash are fine.
    const ok = await s.call("POST", "/api/admin/claim", { tok: owner, body: { code: ` ${code.replace("-", "").toLowerCase()} ` } });
    assert.equal(ok.status, 200);
    assert.equal((await s.call("POST", "/api/auth/verify", { body: { idToken: owner } })).json.isGlobalAdmin, true);
    assert.equal((await s.call("GET", "/api/runtime-config")).json.adminClaimAvailable, false);
    // Now that there is an admin, the code is spent.
    assert.equal((await s.call("POST", "/api/admin/claim", { tok: token("intruder"), body: { code } })).status, 409);
  } finally {
    await s.stop();
    s.cleanup();
  }
});

// GLOBAL_ADMIN_EMAILS set: the code is only a rescue for a mistyped address. Once the
// named admin has signed in, the site has a working admin and the code is spent.
test("the setup code closes once an admin from GLOBAL_ADMIN_EMAILS has signed in", async () => {
  const s = await startServer({ GLOBAL_ADMIN_EMAILS: "boss@example.com" });
  try {
    const code = (await s.waitForLog(/Admin setup code: ([A-Z0-9]{4}-[A-Z0-9]{4})/))[1];
    assert.equal((await s.call("GET", "/api/runtime-config")).json.adminClaimAvailable, true, "nobody named has signed in yet");
    assert.equal((await s.call("POST", "/api/auth/verify", { body: { idToken: token("boss") } })).json.isGlobalAdmin, true);
    assert.equal((await s.call("GET", "/api/runtime-config")).json.adminClaimAvailable, false);
    assert.equal((await s.call("POST", "/api/admin/claim", { tok: token("intruder"), body: { code } })).status, 409);
  } finally {
    await s.stop();
    s.cleanup();
  }
});

test("too many wrong setup codes close the claim until the next restart", async () => {
  const s = await startServer({ GLOBAL_ADMIN_EMAILS: "", TRUST_CLOUDFLARE: "true" });
  try {
    const code = (await s.waitForLog(/Admin setup code: ([A-Z0-9]{4}-[A-Z0-9]{4})/))[1];
    // Different networks and accounts, so the rate limits aren't what stops them.
    for (let i = 0; i < 30; i += 1) {
      const res = await s.call("POST", "/api/admin/claim", { tok: token(`guesser${i}`), headers: { "CF-Connecting-IP": `203.0.113.${i}` }, body: { code: "AAAA-AAAA" } });
      assert.equal(res.status, 403);
    }
    assert.equal((await s.call("POST", "/api/admin/claim", { tok: token("owner"), headers: { "CF-Connecting-IP": "198.51.100.1" }, body: { code } })).status, 409);
  } finally {
    await s.stop();
    s.cleanup();
  }
});
