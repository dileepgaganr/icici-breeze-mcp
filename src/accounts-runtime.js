// Per-account Breeze client registry + multi-account helpers.
// Kept free of MCP/stdio side effects so it can be unit-tested with mocks.
// NEVER writes to stdout.

import { z } from "zod";
import { cached as realCached } from "./cache.js";
import { callWithRelogin, isAuthError, errText, ACCOUNT_IDS } from "./session-manager.js";

// ── Schemas ──────────────────────────────────────────────────────────

/** Read tools that can fan out to both accounts. */
export const accountReadSchema = z.enum(["default", "pins", "both"])
  .describe("Account to query: 'default' (non-PINS), 'pins', or 'both' (queried in parallel; one failing does not fail the other). Defaults to the active account.")
  .optional();
/** Tools that act on exactly one account (market data, previews and ALL write tools). */
export const accountOneSchema = z.enum(["default", "pins"])
  .describe("Account to use: 'default' (non-PINS) or 'pins'. Defaults to the active account. 'both' is not allowed.")
  .optional();

export function noRelogin(msg) { const e = new Error(msg); e.noRelogin = true; return e; }

// ── Pure helpers ─────────────────────────────────────────────────────

/**
 * Run `fn(id)` for the chosen account(s). A single account returns fn's value
 * unchanged. 'both' runs the accounts in parallel and returns
 * `{default: value|{error}, pins: value|{error}}`; accounts for which
 * `unavailable(id)` returns a message are not attempted (exclusive mode).
 */
export async function runAccounts(spec, activeId, fn, { unavailable = () => null } = {}) {
  if (spec !== "both") return fn(spec || activeId);
  const out = {};
  await Promise.all(ACCOUNT_IDS.map(async (id) => {
    const why = unavailable(id);
    if (why) { out[id] = { error: why, unavailable: true }; return; }
    try { out[id] = await fn(id); } catch (e) { out[id] = { error: errText(e) }; }
  }));
  return Object.fromEntries(ACCOUNT_IDS.map((id) => [id, out[id]]));
}

/** Write tools act on exactly one account. */
export function resolveWriteAccount(spec, activeId) {
  const id = spec === undefined || spec === null ? activeId : spec;
  if (id === "both") throw new Error("write tools act on exactly one account: use 'default' or 'pins' (not 'both')");
  if (!ACCOUNT_IDS.includes(id)) throw new Error(`unknown account "${id}": use 'default' or 'pins'`);
  return id;
}

/** Add `account` and `label` to a write response so it is always clear which account traded. */
export function echoAccount(res, id, label) {
  return res && typeof res === "object" && !Array.isArray(res) ? { account: id, label, ...res } : { account: id, label, result: res };
}

/**
 * Run a write tool body for one account. Returns {ok:true,data} (data echoes the
 * account) or {ok:false,message} (message names the account when known).
 */
export async function runWrite(spec, activeId, accounts, run) {
  let id;
  try {
    id = resolveWriteAccount(spec, activeId);
    const res = await run(id);
    return { ok: true, data: echoAccount(res, id, accounts[id].label) };
  } catch (e) {
    return { ok: false, message: `${id ? `[account=${id} (${accounts[id]?.label})] ` : ""}${errText(e)}` };
  }
}

const num = (v) => { const n = typeof v === "string" ? Number(v.replace(/,/g, "")) : v; return typeof n === "number" && Number.isFinite(n) ? n : null; };
const rowsOf = (r) => (r && Array.isArray(r.Success) ? r.Success : null);

/**
 * Counts + best-effort totals. Holdings totals are only emitted when EVERY row
 * has numeric `quantity` and `average_price` (and `current_market_price` for
 * market value). These field names come from ICICI's docs and are UNVERIFIED
 * against live data; otherwise totals are null. Positions: counts only.
 */
export function summarizeOverview({ portfolioHoldings, demat, positions }) {
  const hRows = rowsOf(portfolioHoldings);
  const pRows = rowsOf(positions);
  const dRows = rowsOf(demat);
  const summary = {
    portfolio_holdings_count: hRows ? hRows.length : null,
    demat_holdings_count: dRows ? dRows.length : null,
    positions_count: pRows ? pRows.length : null,
    invested_value: null, market_value: null,
    totals_note: "Totals use quantity*average_price (invested) and quantity*current_market_price (market value) and are only emitted when every portfolio-holdings row has those numeric fields; they are best-effort and UNVERIFIED against live data. Positions: counts only.",
  };
  if (hRows && hRows.length) {
    const q = hRows.map((r) => num(r.quantity)), a = hRows.map((r) => num(r.average_price)), c = hRows.map((r) => num(r.current_market_price));
    if (q.every((x) => x !== null) && a.every((x) => x !== null)) summary.invested_value = Math.round(hRows.reduce((s, _, i) => s + q[i] * a[i], 0) * 100) / 100;
    if (q.every((x) => x !== null) && c.every((x) => x !== null)) summary.market_value = Math.round(hRows.reduce((s, _, i) => s + q[i] * c[i], 0) * 100) / 100;
  }
  return summary;
}

// ── Runtime ──────────────────────────────────────────────────────────

/**
 * @param {object} o
 * @param {object} o.accounts           id -> {label, apiKey, apiSecret, sessionToken}
 * @param {object} o.sessionMgr         session manager
 * @param {Function} o.BreezeConnect    SDK constructor (injectable for tests)
 * @param {Function} o.getActiveId      () => active account id
 * @param {Function} [o.authUrl]        () => login URL shown in errors
 */
export function createRuntime({ accounts, sessionMgr, BreezeConnect, getActiveId, authUrl = () => "http://localhost:9080/login", log = (m) => console.error(m), cachedFn = realCached }) {
  const slots = {};
  const slot = (id) => (slots[id] ||= { breeze: null, sessionActive: false, initPromise: null, initToken: null, gen: 0 });

  function resolveId(id) {
    const r = id || getActiveId();
    if (!accounts[r]) throw noRelogin(`unknown account "${r}"`);
    return r;
  }

  /** Reset ONLY this account's client (token changed / refreshed). */
  function resetClient(id) {
    const c = slot(id);
    c.gen += 1; c.breeze = null; c.sessionActive = false; c.initPromise = null; c.initToken = null;
  }

  async function initSession(id, allowRelogin) {
    const acct = accounts[id]; const c = slot(id);
    if (!acct.apiKey) throw noRelogin(`${acct.label} API key not set`);
    if (!acct.apiSecret) throw noRelogin(`${acct.label} API secret not set`);

    if (!acct.sessionToken) {
      if (allowRelogin && sessionMgr.isConfigured(id)) {
        const r = await sessionMgr.refreshAccount(id, { force: true });
        if (r.ok && accounts[id].sessionToken) return initSession(id, false);
        throw noRelogin(`${acct.label} has no session token and auto-login failed: ${r.message || r.status}`);
      }
      throw noRelogin(`${acct.label} session token not set — login at ${authUrl()} (select your ${acct.label} account)`);
    }

    const gen = c.gen;
    const staleToken = acct.sessionToken;
    const client = new BreezeConnect({ appKey: acct.apiKey });
    try {
      log(`Initializing ${acct.label} session (downloading instrument lists)...`);
      await client.generateSession(acct.apiSecret, staleToken);
    } catch (e) {
      const msg = errText(e).split(/\n\s+at /)[0];
      if (allowRelogin && sessionMgr.isConfigured(id) && (await sessionMgr.isTokenValid(id)) === "invalid") {
        const r = await sessionMgr.refreshAccount(id, { force: true, ifTokenIs: staleToken });
        if (r.ok) return initSession(id, false);
        throw noRelogin(`${acct.label} session expired and auto-login failed: ${r.message || r.status}`);
      }
      throw noRelogin(`${acct.label} session failed: ${msg} — re-login at ${authUrl()}`);
    }
    if (c.gen !== gen) return ensureBreezeClient(id); // token changed mid-init: discard, start over
    c.breeze = client; c.sessionActive = true; c.initToken = staleToken;
    log(`${acct.label} session initialized`);
    // Record the account fingerprint (non-blocking; failures are ignored).
    Promise.resolve(sessionMgr.refreshIdentity?.(id)).catch(() => {});
    return client;
  }

  /** In exclusive mode, make `id` the live session first (auto-switch, capped). */
  async function prepare(id) {
    const sw = await sessionMgr.switchTo(id);
    if (!sw.ok) throw noRelogin(sw.message || `could not switch to ${accounts[id].label}`);
  }

  async function ensureBreezeClient(account) {
    const id = resolveId(account);
    await prepare(id);
    const c = slot(id);
    if (c.breeze && c.sessionActive) return c.breeze;
    if (c.initPromise) return c.initPromise;
    const p = initSession(id, true).finally(() => { if (c.initPromise === p) c.initPromise = null; });
    c.initPromise = p;
    return p;
  }

  function assertWritable(id) {
    if (id === "pins" && sessionMgr.sameAccountDetected() && !sessionMgr.allowIdentical()) {
      throw noRelogin(`Refusing PINS write: the PINS session has the same account identity as the default account (${sessionMgr.sameAccountInfo()}). Orders would go to the default account. Fix BREEZE_ACCOUNT_MATCH_PINS / PINS login, or set BREEZE_ALLOW_IDENTICAL_ACCOUNTS=true if you have verified they are distinct.`);
    }
  }

  /**
   * Run fn(client) on `account` (default: active). On an auth rejection it
   * auto-logs-in THAT account and retries once. Writes only retry on
   * unambiguous auth rejections (the order was not accepted).
   */
  async function callBreeze(fn, { write = false, account } = {}) {
    const id = resolveId(account);
    if (write) assertWritable(id);
    let tokenUsed = accounts[id].sessionToken;
    return callWithRelogin({
      write,
      run: async () => {
        const client = await ensureBreezeClient(id);
        tokenUsed = accounts[id].sessionToken;
        return fn(client);
      },
      refresh: async () => {
        if (!sessionMgr.isConfigured(id)) return { ok: false };
        const r = await sessionMgr.refreshAccount(id, { force: true, ifTokenIs: tokenUsed });
        if (r.ok) resetClient(id);
        return r;
      },
    });
  }

  /** Cached read; cacheArgs must already include the account id when account-specific. */
  function cachedBreeze(cacheArgs, ttlMs, fn, { prefix = "breeze", account, shouldCache = () => true } = {}) {
    const id = resolveId(account);
    return cachedFn(prefix, cacheArgs, ttlMs, () => callBreeze(fn, { account: id }), (d) => !isAuthError(d) && shouldCache(d));
  }

  /** Background-init clients whose token is valid (never blocks; skips the non-live account in exclusive mode). */
  async function warmUp(ids = ACCOUNT_IDS) {
    const started = [];
    for (const id of ids) {
      try {
        const c = slot(id);
        if (!accounts[id]?.sessionToken || (c.breeze && c.sessionActive) || c.initPromise) continue;
        if (sessionMgr.exclusiveUnavailable(id)) continue;
        if ((await sessionMgr.isTokenValid(id)) !== "valid") continue;
        await ensureBreezeClient(id);
        started.push(id);
      } catch (e) { log(`background init of ${accounts[id]?.label || id} failed: ${errText(e)}`); }
    }
    return started;
  }

  const isActive = (id) => !!(slots[id]?.breeze && slots[id].sessionActive);
  const clientState = (id) => ({ initialized: isActive(id), initializing: !!slots[id]?.initPromise });

  return { ensureBreezeClient, callBreeze, cachedBreeze, resetClient, warmUp, isActive, clientState, resolveId };
}
