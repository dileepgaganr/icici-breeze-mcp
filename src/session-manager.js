// Session manager: per-account credentials, token validity checks, auto-login
// with lockout-safe backoff, keep-alive, and retry-on-auth-error helpers.
// Shared by the MCP server and the login CLI. NEVER writes to stdout.

import fs from "fs";
import path from "path";
import https from "https";
import crypto from "crypto";
import os from "os";
import { autoLogin as realAutoLogin, LoginCredentialError } from "./auto-login.js";

export const ACCOUNT_IDS = ["default", "pins"];
const BACKOFF_BASE_MS = 15 * 60_000;
const BACKOFF_MAX_MS = 2 * 60 * 60_000;

// ── Env / config ─────────────────────────────────────────────────────

export function envKeyFor(accountId) {
  return accountId === "pins" ? "BREEZE_SESSION_TOKEN_PINS" : "BREEZE_SESSION_TOKEN";
}

const truthy = (v, dflt) => {
  if (v === undefined || v === null || String(v).trim() === "") return dflt;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
};
const val = (v) => (v && String(v).trim() ? String(v).trim() : undefined);

export function createSettings() {
  return { autoLoginFlag: true, keepAliveMinutes: 30, headless: true, allowIdenticalAccounts: false };
}

/**
 * Build/refresh `accounts` and `settings` from an env map (process.env, or
 * process.env overlaid with a freshly parsed .env). Returns the ids whose
 * session token changed.
 */
export function applyEnv(accounts, settings, env) {
  const changedTokens = [];
  const defs = {
    default: { label: "Non-PINS", envPrefix: "BREEZE", sfx: "" },
    pins: { label: "PINS", envPrefix: "BREEZE_PINS", sfx: "_PINS" },
  };
  for (const id of ACCOUNT_IDS) {
    const { label, envPrefix, sfx } = defs[id];
    const a = (accounts[id] ||= { label, envPrefix, sessionToken: null });
    a.label = label; a.envPrefix = envPrefix;
    a.apiKey = val(env[`BREEZE_API_KEY${sfx}`]) || val(env.BREEZE_API_KEY);
    a.apiSecret = val(env[`BREEZE_API_SECRET${sfx}`]) || val(env.BREEZE_API_SECRET);
    const tok = val(env[`BREEZE_SESSION_TOKEN${sfx}`]);
    if (tok && tok !== a.sessionToken) { a.sessionToken = tok; changedTokens.push(id); }
    else if (a.sessionToken === undefined) a.sessionToken = null;
    // PINS user/password/totp fall back to the default account's.
    a.creds = {
      userId: val(env[`BREEZE_USER_ID${sfx}`]) || val(env.BREEZE_USER_ID),
      password: val(env[`BREEZE_PASSWORD${sfx}`]) || val(env.BREEZE_PASSWORD),
      totpSecret: val(env[`BREEZE_TOTP_SECRET${sfx}`]) || val(env.BREEZE_TOTP_SECRET),
      accountMatch: val(env[`BREEZE_ACCOUNT_MATCH${sfx}`]),
    };
  }
  settings.autoLoginFlag = truthy(env.BREEZE_AUTO_LOGIN, true);
  const km = parseInt(env.BREEZE_KEEPALIVE_MINUTES, 10);
  settings.keepAliveMinutes = Number.isFinite(km) && km > 0 ? km : 30;
  settings.headless = truthy(env.BREEZE_AUTOLOGIN_HEADLESS, true);
  settings.allowIdenticalAccounts = truthy(env.BREEZE_ALLOW_IDENTICAL_ACCOUNTS, false);
  return changedTokens;
}

/** Replace/append KEY=value in an env file without regex-substitution pitfalls. */
export async function writeEnvToken(envPath, key, token) {
  let env = "";
  try { env = await fs.promises.readFile(envPath, "utf-8"); } catch (_) {}
  const re = new RegExp(`^${key}=.*$`, "m");
  if (re.test(env)) env = env.replace(re, () => `${key}=${token}`);
  else env += (env.endsWith("\n") || env === "" ? "" : "\n") + `${key}=${token}\n`;
  await fs.promises.writeFile(envPath, env);
}

// ── Auth-error detection ─────────────────────────────────────────────

// "Resource not available." is what customerdetails returns for an expired session (read tools only).
const LOOSE_RE = /resource not available|session|expired|invalid.*(key|token)|unauthori[sz]ed|login|authenticate credentials/i;
const STRICT_RE = /(session|token).{0,30}(expired|invalid)|invalid.{0,20}(session|token|key)|unauthori[sz]ed|authenticate credentials/i;

export function errText(e) {
  if (e == null) return "";
  if (typeof e === "string") return e;
  return e.message || String(e);
}

/**
 * True when a thrown error or an SDK result looks like an auth rejection.
 * `strict` (used for order-writing tools) only accepts unambiguous signals.
 */
export function isAuthError(x, { strict = false } = {}) {
  if (x == null || x.noRelogin) return false;
  const re = strict ? STRICT_RE : LOOSE_RE;
  if (typeof x === "string" || x instanceof Error) {
    // SDK throws strings carrying a stack trace: only inspect the first line(s).
    const head = errText(x).split(/\n\s+at /)[0].slice(0, 400);
    return /status code (401|403)\b/.test(head) || re.test(head);
  }
  if (typeof x === "object") {
    const status = Number(x.Status);
    if (status === 401 || status === 403) return true;
    const failed = x.Success === null || x.Success === undefined || x.Success === "";
    if (failed && typeof x.Error === "string" && x.Error) return re.test(x.Error);
  }
  return false;
}

/**
 * Run `run()`; if it fails with an auth error, `refresh()` and run once more.
 * `refresh()` resolves `{ok}`. A second failure is returned/thrown as-is.
 */
export async function callWithRelogin({ run, refresh, write = false }) {
  let first, thrown;
  try { first = await run(); } catch (e) { thrown = e; }
  const authFail = thrown !== undefined ? isAuthError(thrown, { strict: write }) : isAuthError(first, { strict: write });
  if (!authFail) { if (thrown !== undefined) throw thrown; return first; }
  let r;
  try { r = await refresh(); } catch (e) { r = { ok: false, message: errText(e) }; }
  if (!r?.ok) { if (thrown !== undefined) throw thrown; return first; }
  return run();
}

// ── Token validity (no instrument download) ──────────────────────────

/** GET customerdetails; resolves the parsed JSON object or null (network/parse failure). */
function customerDetailsHttp({ apiKey, token, timeoutMs = 15000, hostname = "api.icicidirect.com", requestFn = https.request }) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ SessionToken: token, AppKey: apiKey });
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const req = requestFn({
      hostname, path: "/breezeapi/api/v1/customerdetails", method: "GET",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let j;
        try { j = JSON.parse(Buffer.concat(chunks).toString("utf-8")); } catch (_) { return finish(null); }
        finish(j && typeof j === "object" ? j : null);
      });
      res.on("error", () => finish(null));
    });
    req.on("timeout", () => { req.destroy(); finish(null); });
    req.on("error", () => finish(null));
    req.end(body);
  });
}

/** @returns {Promise<"valid"|"invalid"|"unknown">} */
export async function checkTokenHttp(opts) {
  const j = await customerDetailsHttp(opts);
  if (j && "Success" in j) return j.Success ? "valid" : "invalid";
  return "unknown";
}

/** customerdetails `Success` object, or null when unavailable. */
export async function fetchIdentityHttp(opts) {
  const j = await customerDetailsHttp(opts);
  return j && j.Success && typeof j.Success === "object" ? j.Success : null;
}

const VOLATILE_KEY_RE = /session|token|time|date|status|stamp/i;
function stable(v) {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v).sort()) if (!VOLATILE_KEY_RE.test(k)) o[k] = stable(v[k]);
    return o;
  }
  return v;
}
/**
 * Non-sensitive account fingerprint: sha256 of customerdetails `Success` minus
 * volatile keys (session token, last-login/exchange times, dates, statuses).
 * Only the hash is ever stored.
 */
export function fingerprintIdentity(success) {
  if (!success || typeof success !== "object") return null;
  const stripped = stable(success);
  if (!Object.keys(stripped).length) return null;
  return crypto.createHash("sha256").update(JSON.stringify(stripped)).digest("hex").slice(0, 16);
}

// ── Cross-process helpers ────────────────────────────────────────────

const DAY_MS = 86_400_000;
const otherId = (id) => (id === "pins" ? "default" : "pins");

/** Read KEY=value from an env file without touching process.env. */
export function readEnvToken(envPath, key) {
  try {
    const m = fs.readFileSync(envPath, "utf-8").match(new RegExp(`^${key}=(.*)$`, "m"));
    const v = m && m[1].trim().replace(/^["']|["']$/g, "");
    return v || null;
  } catch (_) { return null; }
}

/** Heartbeat written by the container refresher is "fresh" within 2x the keep-alive interval. */
export function heartbeatFresh(hb, nowMs, keepAliveMinutes) {
  const at = hb && typeof hb.at === "string" ? Date.parse(hb.at) : NaN;
  if (!Number.isFinite(at)) return false;
  const age = nowMs - at;
  return age >= -60_000 && age < 2 * keepAliveMinutes * 60_000;
}
export function readHeartbeat(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf-8")); } catch (_) { return null; }
}
/** In-place write (no rename: renames break single-file bind mounts). */
export function writeHeartbeat(file, payload) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(payload, null, 2), { mode: 0o600 });
  } catch (_) {}
}

// ── Manager ──────────────────────────────────────────────────────────

const fp = (c) => crypto.createHash("sha256").update(JSON.stringify([c?.userId, c?.password, c?.totpSecret, c?.accountMatch])).digest("hex").slice(0, 16);
const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

export function createSessionManager({
  accounts, settings, envPath,
  statePath = envPath ? path.join(path.dirname(envPath), "logs", "session-state.json") : null,
  debugDir = envPath ? path.join(path.dirname(envPath), "logs") : undefined,
  lockPath = statePath ? path.join(path.dirname(statePath), "login.lock") : null,
  heartbeatPath = statePath ? path.join(path.dirname(statePath), "refresher-heartbeat.json") : null,
  autoLogin = realAutoLogin,
  checkToken = checkTokenHttp,
  fetchIdentity = fetchIdentityHttp,
  now = () => Date.now(),
  log = (m) => console.error(m),
  onTokenChanged = () => {},
  onKeepAlive = async () => {},
  backoffBaseMs = BACKOFF_BASE_MS,
  backoffMaxMs = BACKOFF_MAX_MS,
  maxLoginsPer24h = 6,
  maxLoginsPer24hExclusive = 10, // exclusive mode legitimately switches (<=20/day total)
  maxSwitchesPerDay = 20,
  minSwitchGapMs = 120_000,
  lockWaitMs = 240_000, lockPollMs = 500, lockStaleMs = 180_000,
  validRecencyMs = 60 * 60_000,
} = {}) {
  const state = {};
  const inflight = {};
  let queue = Promise.resolve(); // serialize browsers: one login at a time (per process)
  let switchQueue = Promise.resolve();
  let keepTimer = null, keepInitTimer = null;

  // Global (cross-account) persisted state.
  const g = {
    sessionMode: "unknown", sessionModeAt: null, sessionModeReason: null,
    exclusiveEvidence: [], concurrentObservations: 0,
    liveAccount: "default", switchLog: [], updatedAt: 0,
  };

  const st = (id) => (state[id] ||= {
    lastLoginAt: null, lastCheckAt: null, lastCheckResult: null, lastValidAt: null, lastError: null,
    nextAllowedAttemptAt: null, failures: 0, disabledReason: null, fp: null, loginAttempts: [],
    identityFp: null, identityAt: null, sameAccount: null, updatedAt: 0,
  });
  const iso = (t) => (t ? new Date(t).toISOString() : null);
  const allowIdentical = () => !!settings.allowIdenticalAccounts;
  const union = (a = [], b = []) => [...new Set([...a, ...b].map((x) => JSON.stringify(x)))].map((x) => JSON.parse(x));

  function readFile() { try { return JSON.parse(fs.readFileSync(statePath, "utf-8")); } catch (_) { return {}; } }
  function loadState() {
    if (!statePath) return;
    const f = readFile();
    for (const id of ACCOUNT_IDS) if (f[id] && (f[id].updatedAt || 0) > st(id).updatedAt) Object.assign(st(id), f[id]);
    if (f._global && (f._global.updatedAt || 0) > g.updatedAt) Object.assign(g, f._global);
  }
  // Merge-safe: re-read the file, union the append-only lists, then write in place.
  function writeFileState(mutate) {
    if (!statePath) return;
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      const f = readFile();
      mutate(f);
      fs.writeFileSync(statePath, JSON.stringify(f, null, 2), { mode: 0o600 });
    } catch (_) {}
  }
  function saveState(id) {
    st(id).updatedAt = now();
    writeFileState((f) => {
      const prev = f[id] || {};
      st(id).loginAttempts = union(prev.loginAttempts, st(id).loginAttempts).filter((t) => now() - t < DAY_MS);
      f[id] = { ...st(id) };
    });
  }
  function saveGlobal(replace = false) {
    g.updatedAt = now();
    writeFileState((f) => {
      const prev = replace ? {} : f._global || {};
      g.switchLog = union(prev.switchLog, g.switchLog).filter((t) => now() - t < DAY_MS);
      g.exclusiveEvidence = union(prev.exclusiveEvidence, g.exclusiveEvidence).filter((e) => now() - e.at < DAY_MS);
      f._global = { ...g };
    });
  }
  // Changed credentials clear a lock/backoff (the user fixed .env).
  function normalize(id) {
    const s = st(id);
    const cur = fp(accounts[id]?.creds);
    if (s.fp && s.fp !== cur && (s.disabledReason || s.failures)) {
      s.disabledReason = null; s.failures = 0; s.nextAllowedAttemptAt = null; s.lastError = null; s.sameAccount = null;
    }
  }

  function isConfigured(id) {
    const a = accounts[id]; const c = a?.creds;
    return !!(settings.autoLoginFlag && a?.apiKey && c?.userId && c?.password && c?.totpSecret);
  }
  function disabledReason(id) { loadState(); normalize(id); return st(id).disabledReason; }
  function canAutoLogin(id) { return isConfigured(id) && !disabledReason(id); }

  /** @returns {Promise<"valid"|"invalid"|"unknown"|"no_token">} */
  async function isTokenValid(id) {
    const a = accounts[id];
    if (!a?.sessionToken) return "no_token";
    if (!a.apiKey) return "unknown";
    const r = await checkToken({ apiKey: a.apiKey, token: a.sessionToken });
    const s = st(id);
    s.lastCheckAt = now();
    if (r === "valid" || r === "invalid") s.lastCheckResult = r;
    if (r === "valid") s.lastValidAt = now();
    return r;
  }

  async function persistToken(token, id) {
    const a = accounts[id];
    a.sessionToken = token;
    onTokenChanged(id);
    const key = envKeyFor(id);
    try { await writeEnvToken(envPath, key, token); log(`${a.label} session token saved to .env (${key})`); }
    catch (e) { log(`could not update .env: ${e.message}`); }
  }

  /** Adopt a token another process wrote to .env. Returns true if it changed. */
  function adoptEnvToken(id) {
    if (!envPath) return false;
    const t = readEnvToken(envPath, envKeyFor(id));
    if (t && t !== accounts[id].sessionToken) { accounts[id].sessionToken = t; onTokenChanged(id); return true; }
    return false;
  }

  // ── Identity (account fingerprint) ──
  async function fetchFp(id, token) {
    try {
      const a = accounts[id];
      return fingerprintIdentity(await fetchIdentity({ apiKey: a.apiKey, token: token ?? a.sessionToken }));
    } catch (_) { return null; }
  }
  /** Fetch + store the identity fingerprint for the account's current token. */
  async function refreshIdentity(id) {
    if (!accounts[id]?.sessionToken) return null;
    const f = await fetchFp(id);
    if (f) { Object.assign(st(id), { identityFp: f, identityAt: now() }); saveState(id); }
    return f;
  }
  function sameAccountDetected() {
    loadState();
    const d = st("default"), p = st("pins");
    return !!(p.sameAccount || (d.identityFp && p.identityFp && d.identityFp === p.identityFp));
  }
  function sameAccountInfo() {
    if (!sameAccountDetected()) return null;
    return st("pins").sameAccount?.explanation
      || "default and PINS sessions return an identical account fingerprint, so they are the same ICICI account; PINS write tools are refused";
  }

  // ── Session mode (exclusive detection + live account) ──
  const isExclusive = () => { loadState(); return g.sessionMode === "exclusive"; };
  const getLive = () => { loadState(); return g.liveAccount; };
  function setLive(id) { if (ACCOUNT_IDS.includes(id)) { g.liveAccount = id; saveGlobal(); } }
  function exclusiveUnavailable(id) {
    loadState();
    if (g.sessionMode !== "exclusive" || id === g.liveAccount) return null;
    const live = accounts[g.liveAccount]?.label || g.liveAccount;
    return `ICICI allows only one active session per API key for this login (exclusive mode detected ${g.sessionModeAt}). ${accounts[id]?.label || id} is not the live session (live: ${live}). Using it logs ${live} out; this happens automatically on direct use (max ${maxSwitchesPerDay} switches/day, 1 per ${Math.round(minSwitchGapMs / 60000)} min).`;
  }
  function recordEvidence(loggedIn, invalidated) {
    g.exclusiveEvidence = [...g.exclusiveEvidence, { at: now(), loggedIn, invalidated }].filter((e) => now() - e.at < DAY_MS);
    if (g.exclusiveEvidence.length >= 2 && g.sessionMode !== "exclusive") {
      g.sessionMode = "exclusive"; g.sessionModeAt = iso(now()); g.liveAccount = loggedIn;
      g.sessionModeReason = `Logging into one account invalidated the other account's session ${g.exclusiveEvidence.length} times within 24h: ICICI appears to allow one active session per API key for this login.`;
      log(`session mode -> exclusive (${g.sessionModeReason})`);
    }
    saveGlobal();
  }
  function resetMode() {
    Object.assign(g, { sessionMode: "unknown", sessionModeAt: null, sessionModeReason: null, exclusiveEvidence: [], concurrentObservations: 0, switchLog: [] });
    saveGlobal(true);
    return modeInfo();
  }
  function modeInfo() {
    loadState();
    const ev = g.exclusiveEvidence.filter((e) => now() - e.at < DAY_MS);
    const sw = g.switchLog.filter((t) => now() - t < DAY_MS);
    return {
      session_mode: g.sessionMode, session_mode_since: g.sessionModeAt, session_mode_reason: g.sessionModeReason,
      live_account: g.liveAccount,
      exclusive_evidence: { count_24h: ev.length, required: 2, events: ev.map((e) => ({ at: iso(e.at), logged_in: e.loggedIn, invalidated: e.invalidated })) },
      concurrent_observations: g.concurrentObservations,
      switches_last_24h: sw.length, switch_limit_per_day: maxSwitchesPerDay,
      last_switch_at: sw.length ? iso(sw[sw.length - 1]) : null,
      same_account_detected: sameAccountDetected(), same_account_explanation: sameAccountInfo(),
    };
  }

  // ── Rate guard / gates ──
  const recentAttempts = (id) => st(id).loginAttempts.filter((t) => now() - t < DAY_MS).sort((x, y) => x - y);
  const maxLogins = () => (g.sessionMode === "exclusive" ? maxLoginsPer24hExclusive : maxLoginsPer24h);
  function gate(id) {
    const s = st(id);
    if (s.nextAllowedAttemptAt && now() < s.nextAllowedAttemptAt) {
      return { ok: false, status: "backoff", message: `waiting after failed login: ${s.lastError || ""}`.trim(), nextAllowedAttemptAt: iso(s.nextAllowedAttemptAt) };
    }
    const att = recentAttempts(id);
    if (att.length >= maxLogins()) {
      const until = att[att.length - maxLogins()] + DAY_MS;
      return { ok: false, status: "backoff", rateGuard: true, message: `rate guard: ${att.length} auto-logins for this account in the last 24h (max ${maxLogins()}); next allowed after ${iso(until)}`, nextAllowedAttemptAt: iso(until) };
    }
    return null;
  }

  // ── Cross-process login lock (logs/login.lock, O_EXCL) ──
  async function acquireLock() {
    if (!lockPath) return () => {};
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const deadline = Date.now() + lockWaitMs;
    for (;;) {
      try {
        const fd = fs.openSync(lockPath, "wx", 0o600);
        try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, host: os.hostname(), at: now() })); } finally { fs.closeSync(fd); }
        return () => { try { fs.unlinkSync(lockPath); } catch (_) {} };
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        let at = NaN;
        try { at = Number(JSON.parse(fs.readFileSync(lockPath, "utf-8")).at); } catch (_) {}
        if (!Number.isFinite(at)) { try { at = fs.statSync(lockPath).mtimeMs; } catch (_) { continue; } }
        if (now() - at > lockStaleMs) { log("login lock is stale; taking over"); try { fs.unlinkSync(lockPath); } catch (_) {} continue; }
        if (Date.now() > deadline) throw new Error("timed out waiting for the login lock held by another process");
        await sleepReal(lockPollMs);
      }
    }
  }

  async function failLogin(id, message, { cred = false, sameAccount = false } = {}) {
    const a = accounts[id]; const s = st(id);
    s.failures += 1; s.fp = fp(a.creds); s.lastError = String(message).slice(0, 300);
    const delay = Math.min(backoffBaseMs * 2 ** (s.failures - 1), backoffMaxMs);
    s.nextAllowedAttemptAt = now() + delay;
    if (cred) s.disabledReason = `credentials rejected by ICICI (${s.lastError}); fix BREEZE_USER_ID/PASSWORD/TOTP in .env`;
    if (sameAccount) {
      s.sameAccount = { at: iso(now()), explanation: s.lastError };
      // Every retry would create a new session on the shared login and log the
      // default account out, so stop until .env credentials / account match change.
      s.disabledReason = `PINS resolves to the same account as default; auto-login disabled until BREEZE_ACCOUNT_MATCH_PINS or PINS credentials change. ${s.lastError}`.slice(0, 400);
    }
    saveState(id);
    log(`${a.label} auto-login FAILED: ${s.lastError}${cred || sameAccount ? " — auto-login disabled until credentials/account match change" : ` — next attempt after ${iso(s.nextAllowedAttemptAt)}`}`);
    return { ok: false, status: sameAccount ? "same_account" : cred ? "disabled" : "failed", message: s.lastError, nextAllowedAttemptAt: iso(s.nextAllowedAttemptAt) };
  }

  // State of the other account before we log in (for exclusivity detection).
  async function snapshotOther(id) {
    const o = otherId(id); const oa = accounts[o]; const os_ = st(o);
    if (!oa?.sessionToken) return { wasValid: false };
    try {
      const fresh = os_.lastCheckAt && now() - os_.lastCheckAt < 5 * 60_000;
      const v = fresh ? os_.lastCheckResult : await isTokenValid(o);
      if (v === "valid" && !os_.identityFp) await refreshIdentity(o);
      return { wasValid: v === "valid" && !!os_.lastValidAt && now() - os_.lastValidAt <= validRecencyMs };
    } catch (_) { return { wasValid: false }; }
  }
  async function afterLogin(id, prior) {
    if (!prior.wasValid) return;
    const o = otherId(id);
    try {
      const v = await isTokenValid(o);
      if (v === "invalid") { log(`${accounts[o].label} session became invalid after ${accounts[id].label} login`); recordEvidence(id, o); }
      else if (v === "valid") { g.concurrentObservations += 1; saveGlobal(); }
    } catch (_) {}
  }

  async function loginInner(id, opts, t0) {
    const a = accounts[id]; const s = st(id);
    s.loginAttempts = [...recentAttempts(id), now()];
    saveState(id);
    const prior = await snapshotOther(id);
    let token;
    try {
      token = await autoLogin({ apiKey: a.apiKey, ...a.creds, headless: settings.headless, debugDir, account: id });
    } catch (e) {
      const cred = e instanceof LoginCredentialError || e?.name === "LoginCredentialError";
      if (e?.code === "ACCOUNT_SELECTION_REQUIRED") {
        s.disabledReason = `${errText(e).slice(0, 300)}`;
      }
      const r = await failLogin(id, errText(e), { cred });
      if (e?.code === "ACCOUNT_SELECTION_REQUIRED") { s.fp = fp(a.creds); saveState(id); r.status = "disabled"; }
      return r;
    }
    const newFp = await fetchFp(id, token);
    if (id === "pins" && newFp && !allowIdentical() && st("default").identityFp === newFp) {
      await afterLogin(id, prior);
      return failLogin(id, "PINS login returned the same account identity as the default account (shared login and API key, and no distinct account was selected). Token NOT saved. Set BREEZE_ACCOUNT_MATCH_PINS (see `npm run login -- --account pins --headed --discover`) or give PINS its own login.", { sameAccount: true });
    }
    await persistToken(token, id);
    Object.assign(s, { lastLoginAt: now(), lastError: null, failures: 0, nextAllowedAttemptAt: null, disabledReason: null, fp: null, sameAccount: null });
    if (newFp) Object.assign(s, { identityFp: newFp, identityAt: now() });
    saveState(id);
    if (g.sessionMode === "exclusive") { g.liveAccount = id; saveGlobal(); }
    log(`${a.label} auto-login OK (${now() - t0}ms)`);
    await afterLogin(id, prior);
    return { ok: true, status: "refreshed" };
  }

  async function doLogin(id, opts) {
    const t0 = now();
    let release;
    try { release = await acquireLock(); }
    catch (e) { return { ok: false, status: "failed", message: `could not get login lock: ${errText(e)}` }; }
    try {
      // Another process may have refreshed / changed state while we waited.
      loadState();
      if (adoptEnvToken(id) && (await isTokenValid(id)) === "valid") {
        log(`${accounts[id].label}: another process already refreshed the session; adopted its token`);
        return { ok: true, status: "adopted" };
      }
      const blocked = gate(id);
      if (blocked) return blocked;
      return await loginInner(id, opts, t0);
    } finally { release(); }
  }

  /**
   * Make sure `id` has a working token. Single-flight per account.
   * opts.force: skip the validity check. opts.ifTokenIs: no-op if the token
   * already differs from the stale one the caller used (someone refreshed).
   * opts.allowSwitch: permit logging into the non-live account in exclusive mode.
   */
  function refreshAccount(id, opts = {}) {
    if (inflight[id]) return inflight[id];
    const p = (async () => {
      loadState(); normalize(id);
      const a = accounts[id]; const s = st(id);
      if (!a) return { ok: false, status: "failed", message: `unknown account ${id}` };
      if (!opts.allowSwitch) {
        const blk = exclusiveUnavailable(id);
        if (blk) return { ok: false, status: "exclusive_blocked", message: blk };
      }
      if (opts.ifTokenIs && a.sessionToken && a.sessionToken !== opts.ifTokenIs) return { ok: true, status: "already_refreshed" };
      if (!opts.force && a.sessionToken) {
        const v = await isTokenValid(id);
        if (v === "valid") return { ok: true, status: "valid" };
        if (v === "unknown") return { ok: true, status: "unknown", message: "could not verify session (network); not re-logging in" };
      }
      if (!isConfigured(id)) return { ok: false, status: "not_configured", message: "auto-login not configured (need BREEZE_USER_ID, BREEZE_PASSWORD, BREEZE_TOTP_SECRET and API key; BREEZE_AUTO_LOGIN not false)" };
      if (s.disabledReason) return { ok: false, status: "disabled", message: s.disabledReason };
      const blocked = gate(id);
      if (blocked) return blocked;
      const run = queue.then(() => doLogin(id, opts));
      queue = run.catch(() => {});
      return run;
    })().finally(() => { delete inflight[id]; });
    inflight[id] = p;
    return p;
  }

  /**
   * Exclusive mode: make `id` the live session by logging into it (which logs the
   * other account out). Serialized; capped at maxSwitchesPerDay and one per minSwitchGapMs.
   * No-op (ok) outside exclusive mode or when `id` is already live.
   */
  function switchTo(id) {
    const run = switchQueue.then(() => doSwitch(id));
    switchQueue = run.catch(() => {});
    return run;
  }
  async function doSwitch(id) {
    loadState();
    if (g.sessionMode !== "exclusive" || id === g.liveAccount) return { ok: true, status: "not_needed" };
    const a = accounts[id];
    if (a?.sessionToken && (await isTokenValid(id)) === "valid") { setLive(id); return { ok: true, status: "not_needed", message: "session already valid" }; }
    const t = now();
    const recent = g.switchLog.filter((x) => t - x < DAY_MS).sort((x, y) => x - y);
    if (recent.length >= maxSwitchesPerDay) {
      return { ok: false, status: "switch_limited", message: `automatic account switch limit reached (${maxSwitchesPerDay} per 24h); next switch allowed after ${iso(recent[0] + DAY_MS)}. ICICI allows only one active session per API key for this login.` };
    }
    const last = recent[recent.length - 1];
    if (last && t - last < minSwitchGapMs) {
      return { ok: false, status: "switch_limited", message: `account switched ${Math.round((t - last) / 1000)}s ago; at most one switch per ${Math.round(minSwitchGapMs / 60000)} min (retry after ${iso(last + minSwitchGapMs)}). ICICI allows only one active session per API key for this login.` };
    }
    if (!isConfigured(id)) return { ok: false, status: "not_configured", message: `cannot switch to ${a?.label || id}: auto-login is not configured` };
    g.switchLog = [...recent, t]; saveGlobal();
    log(`exclusive mode: switching live session to ${a.label}`);
    const r = await refreshAccount(id, { force: true, allowSwitch: true });
    if (r.ok) { setLive(id); return { ...r, status: r.status === "refreshed" ? "switched" : r.status }; }
    return r;
  }

  /** Dry login to discover the post-OTP screen. Never persists a token or counts toward limits. */
  function discover(id) {
    const run = queue.then(async () => {
      loadState(); normalize(id);
      const a = accounts[id]; const s = st(id); const c = a?.creds;
      if (!a?.apiKey || !c?.userId || !c?.password || !c?.totpSecret) return { ok: false, status: "not_configured", message: "need API key, BREEZE_USER_ID, BREEZE_PASSWORD, BREEZE_TOTP_SECRET" };
      if (s.disabledReason && /credentials rejected/.test(s.disabledReason)) return { ok: false, status: "disabled", message: s.disabledReason };
      const release = await acquireLock().catch(() => null);
      if (!release) return { ok: false, status: "failed", message: "could not get login lock" };
      try {
        await autoLogin({ apiKey: a.apiKey, ...c, accountMatch: undefined, headless: settings.headless, debugDir, account: id, discover: true });
        return { ok: true, status: "token_arrived", message: "ICICI returned a token without an account-selection screen; nothing saved" };
      } catch (e) {
        if (e?.code === "DISCOVERED") return { ok: true, status: "discovered", file: e.discoverPath, message: e.message };
        if (e instanceof LoginCredentialError || e?.name === "LoginCredentialError") {
          await failLogin(id, errText(e), { cred: true });
          return { ok: false, status: "disabled", message: errText(e) };
        }
        return { ok: false, status: "failed", message: errText(e).slice(0, 300) };
      } finally { release(); }
    });
    queue = run.catch(() => {});
    return run;
  }

  function resetLock(id) {
    Object.assign(st(id), { disabledReason: null, failures: 0, nextAllowedAttemptAt: null, lastError: null, fp: null, sameAccount: null, loginAttempts: [] });
    saveState(id);
  }

  // ── Keep-alive ──
  function refresherInfo() {
    const hb = heartbeatPath ? readHeartbeat(heartbeatPath) : null;
    const fresh = heartbeatFresh(hb, now(), settings.keepAliveMinutes);
    return { source: fresh ? "container" : "self", heartbeat_at: hb?.at || null };
  }

  /** passive: only check validity and adopt .env tokens (the container refresher owns logins). */
  async function keepAliveOnce({ passive = false } = {}) {
    for (const id of ACCOUNT_IDS) {
      const a = accounts[id];
      try {
        adoptEnvToken(id);
        if (!a || !(a.sessionToken || isConfigured(id))) continue;
        loadState();
        if (g.sessionMode === "exclusive" && id !== g.liveAccount) { log(`keep-alive: ${a.label} skipped (exclusive mode; live account is ${g.liveAccount})`); continue; }
        const v = await isTokenValid(id);
        if (v === "valid") { log(`keep-alive: ${a.label} session valid`); continue; }
        if (v === "unknown") { log(`keep-alive: ${a.label} check inconclusive (network)`); continue; }
        if (passive) { log(`keep-alive: ${a.label} session ${v}; container refresher owns re-login`); continue; }
        if (!canAutoLogin(id)) { log(`keep-alive: ${a.label} session ${v}; auto-login unavailable${disabledReason(id) ? " (disabled)" : ""}`); continue; }
        log(`keep-alive: ${a.label} session ${v}; re-logging in`);
        await refreshAccount(id, { force: true });
      } catch (e) { log(`keep-alive error for ${a?.label || id}: ${errText(e)}`); }
    }
    try { await onKeepAlive(); } catch (_) {}
  }

  function startKeepAlive({ initialDelayMs = 15000 } = {}) {
    stopKeepAlive();
    const every = settings.keepAliveMinutes * 60_000;
    const tick = () => { keepAliveOnce({ passive: refresherInfo().source === "container" }); };
    keepInitTimer = setTimeout(tick, initialDelayMs);
    keepTimer = setInterval(tick, every);
    keepInitTimer.unref?.(); keepTimer.unref?.();
  }
  function stopKeepAlive() {
    if (keepTimer) clearInterval(keepTimer);
    if (keepInitTimer) clearTimeout(keepInitTimer);
    keepTimer = keepInitTimer = null;
  }

  function describe(id) {
    loadState(); normalize(id);
    const a = accounts[id]; const s = st(id);
    return {
      token_set: !!a?.sessionToken,
      auto_login_configured: isConfigured(id),
      auto_login_disabled_reason: s.disabledReason
        || (settings.autoLoginFlag ? null : "BREEZE_AUTO_LOGIN=false"),
      last_login_at: iso(s.lastLoginAt),
      last_check_at: iso(s.lastCheckAt),
      last_error: s.lastError,
      next_allowed_attempt_at: iso(s.nextAllowedAttemptAt),
      logins_last_24h: recentAttempts(id).length,
      login_limit_per_24h: maxLogins(),
      identity_fingerprint: s.identityFp ? s.identityFp.slice(0, 8) : null,
      same_account_detected: id === "pins" ? sameAccountDetected() : false,
    };
  }

  loadState();
  return {
    isConfigured, canAutoLogin, isTokenValid, refreshAccount, persistToken, keepAliveOnce, startKeepAlive, stopKeepAlive,
    describe, resetLock, state: st,
    switchTo, discover, adoptEnvToken, refreshIdentity, sameAccountDetected, sameAccountInfo, allowIdentical,
    isExclusive, getLive, setLive, exclusiveUnavailable, resetMode, modeInfo, refresherInfo, global: g,
  };
}
