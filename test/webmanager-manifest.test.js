// webmanager.json must pass WebManager's own checks (load_manifest in
// webmanager/apps.py, github.com/coolguy1333/WebManager), or WebManager refuses
// to update the live site ("Update would break the app ..."). These are the same
// rules, so a change that would be refused fails here first.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const MANIFEST = path.join(ROOT, "webmanager.json");

// Set by WebManager for every app (apps.py RESERVED_VARIABLES): listing one is refused.
const RESERVED = ["PORT", "HOST", "DATA_DIR", "PUBLIC_URL", "TRUST_PROXY", "WEBMANAGER_APP_ID"];
const NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const HEALTH_RE = /^\/[A-Za-z0-9._~!$&'()*+,;=:@/%-]{0,199}$/;
const chars = (s) => [...s].length; // Python's len() counts code points
const singleLine = (s) => !/[\n\r\0]/.test(s);

const raw = fs.readFileSync(MANIFEST, "utf8");
const manifest = JSON.parse(raw);
const env = manifest.env || [];

test("the manifest's overall shape is what WebManager accepts", () => {
  assert.ok(Buffer.byteLength(raw) <= 64 * 1024, "at most 64 KB");
  assert.ok(manifest && typeof manifest === "object" && !Array.isArray(manifest));
  assert.equal(manifest.type, "app");
  assert.match(manifest.health, HEALTH_RE);
  if (manifest.memory_mb !== undefined) {
    assert.ok(Number.isInteger(manifest.memory_mb) && manifest.memory_mb >= 64 && manifest.memory_mb <= 4096, "memory_mb 64-4096");
  }
  assert.ok(Array.isArray(env) && env.length <= 100, "env is a list of at most 100");
  assert.ok(fs.existsSync(path.join(ROOT, "Dockerfile")), "a Dockerfile next to it");
});

test("env never lists a name WebManager sets itself", () => {
  const listed = env.map((e) => e.name).filter((name) => RESERVED.includes(name));
  assert.deepEqual(listed, [], `WebManager sets ${listed.join(", ")} and refuses an update that lists it`);
});

test("every env entry follows WebManager's rules", () => {
  const seen = new Set();
  for (const [i, entry] of env.entries()) {
    const where = `env entry ${i + 1} (${entry?.name})`;
    assert.ok(entry && typeof entry === "object" && !Array.isArray(entry), `${where} is an object`);
    assert.match(entry.name, NAME_RE, `${where}: name must be UPPER_SNAKE_CASE`);
    assert.ok(!seen.has(entry.name), `${where} is listed more than once`);
    seen.add(entry.name);
    const description = entry.description ?? "";
    assert.ok(typeof description === "string" && chars(description) <= 500, `${where}: description must be text up to 500 characters (is ${chars(String(description))})`);
    if (entry.default !== undefined && entry.default !== null) {
      assert.ok(typeof entry.default === "string" && chars(entry.default) <= 8192 && singleLine(entry.default), `${where}: default must be a single-line string`);
    }
    if (entry.choices !== undefined && entry.choices !== null) {
      const ok = Array.isArray(entry.choices) && entry.choices.length > 0 && entry.choices.length <= 50 &&
        entry.choices.every((c) => typeof c === "string" && c && chars(c) <= 200 && singleLine(c));
      assert.ok(ok, `${where}: choices must be a list of non-empty strings`);
      if (entry.default !== undefined && entry.default !== null) assert.ok(entry.choices.includes(entry.default), `${where}: default must be one of the choices`);
    }
    for (const flag of ["secret", "required"]) {
      if (flag in entry) assert.equal(typeof entry[flag], "boolean", `${where}: ${flag} must be true or false`);
    }
  }
});

test("no .env file is committed (WebManager refuses a repository with one)", () => {
  let tracked = "";
  try {
    tracked = execFileSync("git", ["ls-files", "--", ".env"], { cwd: ROOT, encoding: "utf8" });
  } catch {
    return; // not a git checkout (e.g. an unpacked release): nothing is committed here
  }
  assert.equal(tracked.trim(), "");
});
