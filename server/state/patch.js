// Small writes and reads of the shared document. Instead of sending the whole
// document for every pick, a client sends only what changed, per domain and key:
//
//   { [domain]: { set: { [key]: value }, unset: [key, ...] } }   object domains
//   { [domain]: { value: <whole new value> } }                   arrays / booleans
//
// Domains that hold one map per player (their picks) can also change single
// entries inside a player's map, so one pick is one small change:
//
//   { [domain]: { deep: { [key]: { set: { [inner]: value }, unset: [inner, ...] } } } }
//
// The server answers polls the same way. Keep in sync with public/js/patch.js
// (test/patch.test.js fails if the two drift).
const { DOMAINS } = require("./schema");

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DEEP_DOMAINS = new Set(["predictionsByProfile", "bracketPicksByProfile", "bracketScoreByProfile"]);
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// What changed between two plain objects, as { set, unset } (either may be absent).
function diffKeys(a, b) {
  const set = {};
  const unset = [];
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!has(b, key)) unset.push(key);
    else if (!has(a, key) || !same(a[key], b[key])) set[key] = b[key];
  }
  const out = {};
  if (Object.keys(set).length) out.set = set;
  if (unset.length) out.unset = unset;
  return out;
}

function diffState(prev, next) {
  const patch = {};
  for (const domain of DOMAINS) {
    const a = prev?.[domain];
    const b = next?.[domain];
    if (isPlainObject(a) && isPlainObject(b)) {
      const entry = diffKeys(a, b);
      if (DEEP_DOMAINS.has(domain) && entry.set) {
        // A player's map that existed before and still does: send only what changed inside it.
        for (const key of Object.keys(entry.set)) {
          if (!isPlainObject(a[key]) || !isPlainObject(b[key])) continue;
          entry.deep = entry.deep || {};
          entry.deep[key] = diffKeys(a[key], b[key]);
          delete entry.set[key];
        }
        if (!Object.keys(entry.set).length) delete entry.set;
      }
      if (entry.set || entry.unset || entry.deep) patch[domain] = entry;
    } else if (!same(a, b)) {
      patch[domain] = { value: b };
    }
  }
  return patch;
}

// Throws { status: 400 } on anything that isn't a well-formed patch.
function checkPatch(patch) {
  const bad = (detail) => Object.assign(new Error("invalid_patch"), { status: 400, detail });
  const checkKeys = (keys, domain) => {
    const forbidden = keys.find((k) => FORBIDDEN_KEYS.has(k));
    if (forbidden) throw bad(`key:${domain}:${forbidden}`);
  };
  const checkSetUnset = (entry, domain) => {
    if (has(entry, "set") && !isPlainObject(entry.set)) throw bad(`set:${domain}`);
    if (has(entry, "unset") && !(Array.isArray(entry.unset) && entry.unset.every((k) => typeof k === "string"))) throw bad(`unset:${domain}`);
    checkKeys([...Object.keys(entry.set || {}), ...(entry.unset || [])], domain);
  };
  if (!isPlainObject(patch)) throw bad("not_an_object");
  for (const [domain, entry] of Object.entries(patch)) {
    if (!DOMAINS.includes(domain)) throw bad(`unknown_domain:${domain}`);
    if (!isPlainObject(entry)) throw bad(`entry:${domain}`);
    if (has(entry, "value")) {
      if (has(entry, "set") || has(entry, "unset") || has(entry, "deep")) throw bad(`mixed:${domain}`);
      continue;
    }
    checkSetUnset(entry, domain);
    if (has(entry, "deep")) {
      if (!isPlainObject(entry.deep)) throw bad(`deep:${domain}`);
      checkKeys(Object.keys(entry.deep), domain);
      for (const inner of Object.values(entry.deep)) {
        if (!isPlainObject(inner)) throw bad(`deep:${domain}`);
        checkSetUnset(inner, domain);
      }
    }
  }
}

function applySetUnset(target, { set, unset }) {
  for (const [key, value] of Object.entries(set || {})) target[key] = value;
  for (const key of unset || []) delete target[key];
  return target;
}

// Returns a new state with the patch applied; `state` itself is not modified.
function applyPatch(state, patch) {
  checkPatch(patch);
  const out = { ...state };
  for (const [domain, entry] of Object.entries(patch)) {
    if (has(entry, "value")) {
      out[domain] = entry.value;
      continue;
    }
    const target = applySetUnset(isPlainObject(out[domain]) ? { ...out[domain] } : {}, entry);
    for (const [key, inner] of Object.entries(entry.deep || {})) {
      target[key] = applySetUnset(isPlainObject(target[key]) ? { ...target[key] } : {}, inner);
    }
    out[domain] = target;
  }
  return out;
}

// One patch with the effect of applying `patches` in order. Each key ends up with
// exactly one operation: set (whole value), unset, or deep (changes inside it).
function mergePatches(patches) {
  const merged = {};
  for (const patch of patches) {
    for (const [domain, entry] of Object.entries(patch)) {
      if (has(entry, "value")) {
        merged[domain] = { value: entry.value };
        continue;
      }
      if (merged[domain] && has(merged[domain], "value")) {
        // A keyed change on top of a whole value: fold it into the value.
        merged[domain] = { value: applyPatch({ [domain]: merged[domain].value }, { [domain]: entry })[domain] };
        continue;
      }
      const ops = (merged[domain] ||= { ops: new Map() }).ops;
      for (const [key, value] of Object.entries(entry.set || {})) ops.set(key, { set: value });
      for (const key of entry.unset || []) ops.set(key, { unset: true });
      for (const [key, inner] of Object.entries(entry.deep || {})) {
        const before = ops.get(key);
        if (before && has(before, "set")) {
          ops.set(key, { set: applySetUnset(isPlainObject(before.set) ? { ...before.set } : {}, inner) });
        } else if (before?.unset) {
          ops.set(key, { set: applySetUnset({}, inner) });
        } else {
          const deep = before?.deep || { set: {}, unset: [] };
          for (const [k, v] of Object.entries(inner.set || {})) {
            deep.set[k] = v;
            deep.unset = deep.unset.filter((u) => u !== k);
          }
          for (const k of inner.unset || []) {
            delete deep.set[k];
            if (!deep.unset.includes(k)) deep.unset.push(k);
          }
          ops.set(key, { deep });
        }
      }
    }
  }
  const out = {};
  for (const [domain, entry] of Object.entries(merged)) {
    if (has(entry, "value")) {
      out[domain] = entry;
      continue;
    }
    const result = {};
    for (const [key, op] of entry.ops) {
      if (has(op, "set")) (result.set ||= {})[key] = op.set;
      else if (op.unset) (result.unset ||= []).push(key);
      else {
        const inner = {};
        if (Object.keys(op.deep.set).length) inner.set = op.deep.set;
        if (op.deep.unset.length) inner.unset = op.deep.unset;
        (result.deep ||= {})[key] = inner;
      }
    }
    out[domain] = result;
  }
  return out;
}

// For a client that predates `deep`: replace each deep change with the key's whole
// current value from `state` (the document the patch leads to).
function withoutDeep(patch, state) {
  const out = {};
  for (const [domain, entry] of Object.entries(patch)) {
    if (!entry.deep) {
      out[domain] = entry;
      continue;
    }
    const { deep, ...rest } = entry;
    const set = { ...(rest.set || {}) };
    for (const key of Object.keys(deep)) set[key] = state?.[domain]?.[key];
    out[domain] = { ...rest, set };
  }
  return out;
}

module.exports = { diffState, applyPatch, checkPatch, mergePatches, withoutDeep, DEEP_DOMAINS };
