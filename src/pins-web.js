// READ-ONLY PINS account reader driven through the icicidirect.com WEBSITE
// (the Breeze API cannot select the PINS account; the website's "Select Account"
// switcher can). A website login does not invalidate the Breeze session.
//
// Flow per operation: fresh browser context from the saved storageState ->
// ensure logged in -> ensure PINS selected -> navigate to ONE of three data
// pages -> parse the HTML in Node -> save storageState -> close the context.
//
// SAFETY: this module never navigates to or clicks anything on order / trade /
// transfer / allocate / pledge pages (see assertSafeUrl + the context route
// guard). The only controls it touches are the login form, the OTP form and the
// account-switcher dialog. SECURITY: never log the password, TOTP secret or
// codes; never write to stdout (CLI printing lives in pins-web-cli.js).

import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { totp, secondsRemaining } from "./totp.js";
import { openBrowser, resolveBrowserWs } from "./browser-connect.js";
import {
  AutoLoginError, LoginCredentialError, looksLikeCredentialError, looksLikeOtpError,
  collectPageDescription, writeDiscoverFile, maskUserId,
} from "./auto-login.js";
import { cached as realCached } from "./cache.js";
import { parsePortfolio, parseDematHoldings, parseLimits } from "./pins-web-parsers.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DAY_MS = 86_400_000;

export const BASE = "https://secure.icicidirect.com";
export const LOGIN_URL = `${BASE}/customer/login`;
export const DATA_PAGES = {
  portfolio: { url: `${BASE}/trading/equity/portfoliodetail`, ready: "portfolio", parse: parsePortfolio },
  demat: { url: `${BASE}/trading/equity/DematAllocation`, ready: "demat", parse: parseDematHoldings },
  funds: { url: `${BASE}/trading/equity/limit`, ready: "funds", parse: parseLimits },
};
export const OPS = Object.keys(DATA_PAGES);

export class PinsWebError extends AutoLoginError {
  constructor(message, code = "PINS_WEB_FAILED", extra = {}) {
    super(message, code);
    this.name = "PinsWebError";
    Object.assign(this, extra);
  }
}

/** "[CODE] message" for tool/CLI output. */
export const pinsErrText = (e) => `${e?.code && e.code !== "PINS_WEB_FAILED" ? `[${e.code}] ` : ""}${e?.message || e}`;

// ── URL guard ────────────────────────────────────────────────────────

export const BLOCKED_PATH_RE = /order|placeorder|trade|transfer|allocate|pledge|eatm|payout|squareoff/i;
const ALLOWED_DATA_PATHS = new Set(Object.values(DATA_PAGES).map((p) => new URL(p.url).pathname.toLowerCase()));
const trimPath = (p) => (p.length > 1 ? p.replace(/\/+$/, "") : p).toLowerCase();

/** True when the URL's PATH looks like an order/trade/transfer/... page (the three data pages are explicitly allowed). */
export function isBlockedUrl(url) {
  let u;
  try { u = new URL(url); } catch (_) { return false; }
  let p = u.pathname;
  try { p = decodeURIComponent(p); } catch (_) { /* keep raw */ }
  if (ALLOWED_DATA_PATHS.has(trimPath(p))) return false;
  return BLOCKED_PATH_RE.test(p);
}

/** Throws URL_BLOCKED for order/trade/... paths or any non-icicidirect.com host. Returns the URL when safe. */
export function assertSafeUrl(url) {
  let u;
  try { u = new URL(url); } catch (_) { throw new PinsWebError("refusing to navigate to an unparseable URL", "URL_BLOCKED"); }
  if (!/(^|\.)icicidirect\.com$/i.test(u.hostname)) throw new PinsWebError(`refusing to navigate outside icicidirect.com (${u.hostname})`, "URL_BLOCKED");
  if (isBlockedUrl(url)) throw new PinsWebError(`refusing to navigate to ${u.pathname}: order/trade/transfer/allocate/pledge pages are never visited (read-only reader)`, "URL_BLOCKED");
  return url;
}

// ── Pure helpers ─────────────────────────────────────────────────────

export const maskAccount = (a) => (a ? `***${String(a).slice(-4)}` : null);
const digits = (s) => String(s ?? "").replace(/\D/g, "");

/** Logged out = on a login/session-expired path, or the login form is visible. */
export function detectLoggedOut(st) {
  if (!st) return true;
  let p = "";
  try { p = new URL(st.url || `https://x${st.path || ""}`).pathname; } catch (_) { p = st.path || ""; }
  if (/\/customer\/login|\/login(\.aspx)?\/?$|sessionexpired|session-expired|\/logout/i.test(p)) return true;
  return !!st.hasLoginForm;
}

export const headerShowsAccount = (header, account) => !!account && !!header && header.replace(/\s+/g, "").includes(digits(account));

/** Parse a switcher option value like `IN300000-10000013-7500012345-NRO`. */
export function parseAccountOption(value) {
  const m = String(value ?? "").match(/(IN\d+)-(\d+)-(\d{6,})-?([A-Za-z]*)/);
  return m ? { demat: `${m[1]}-${m[2]}`, account: m[3], type: m[4] || "" } : null;
}

/**
 * Choose the PINS option. `envAccount` (ICICI_WEB_PINS_ACCOUNT) wins; else the single option whose
 * trading account starts with 750 (PINS NRO) or 650 (PINS NRE). Anything but exactly one => error.
 */
export function pickPinsOption(options, { envAccount } = {}) {
  const parsed = (options || []).map((o) => ({ ...o, ...parseAccountOption(o.value) })).filter((o) => o.account);
  const avail = parsed.map((o) => `${maskAccount(o.account)} ${o.type}`.trim()).join(", ") || "none";
  const want = digits(envAccount);
  const matches = want ? parsed.filter((o) => o.account === want) : parsed.filter((o) => /^(750|650)/.test(o.account));
  if (matches.length === 1) return { value: matches[0].value, account: matches[0].account, demat: matches[0].demat, type: matches[0].type };
  if (!matches.length) {
    throw new PinsWebError(want
      ? `ICICI_WEB_PINS_ACCOUNT (${maskAccount(want)}) is not among the account options (${avail})`
      : `no PINS account option (trading account starting 750 or 650) among the options (${avail}); set ICICI_WEB_PINS_ACCOUNT`, "PINS_ACCOUNT_NOT_FOUND");
  }
  throw new PinsWebError(`${matches.length} account options match ${want ? "ICICI_WEB_PINS_ACCOUNT" : "the PINS rule (750/650)"}: ${avail}; set ICICI_WEB_PINS_ACCOUNT to the exact trading account number`, "PINS_ACCOUNT_AMBIGUOUS");
}

/**
 * Classify a login-page snapshot. Snapshot: {path, hasLoginForm, otpCount, captcha, errorText, deviceText, loggedInMarker}.
 * -> logged_in | captcha | otp | error | login_form | device | unknown
 */
export function classifyLoginSnapshot(s) {
  if (!s) return "unknown";
  if (s.loggedInMarker && !s.hasLoginForm && !s.otpCount) return "logged_in";
  if (/^\/trading\//i.test(s.path || "") && !s.hasLoginForm && !s.otpCount) return "logged_in";
  if (s.captcha) return "captcha";
  if (s.otpCount > 0) return "otp";
  if (s.errorText && s.hasLoginForm) return "error";
  if (s.hasLoginForm) return "login_form";
  if (s.deviceText) return "device";
  if (s.errorText) return "error";
  return "unknown";
}

/** ICICI_WEB_KEEPALIVE_MINUTES: default 120, 0 = off. */
export function webKeepAliveMinutes(env = process.env) {
  const raw = String(env.ICICI_WEB_KEEPALIVE_MINUTES ?? "").trim();
  if (raw === "") return 120;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 120;
}

// ── In-page functions (serialised by Playwright: self-contained, no closures) ──

function inPageState() {
  const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none"; };
  const hdr = document.querySelector("#dropdownMenuButton1");
  return {
    url: location.href, path: location.pathname,
    hasLoginForm: vis(document.querySelector("#txtu")) && vis(document.querySelector("#txtp")),
    header: hdr ? (hdr.innerText || hdr.textContent || "").replace(/\s+/g, " ").trim() : null,
  };
}

function inPageLoginSnapshot() {
  const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none"; };
  const q = (s) => Array.from(document.querySelectorAll(s));
  q("[data-pw-otp]").forEach((e) => e.removeAttribute("data-pw-otp"));
  const skip = ["checkbox", "radio", "hidden", "submit", "button", "image"];
  const boxes = q("input[maxlength='1']").filter((e) => vis(e) && !skip.includes((e.type || "").toLowerCase()));
  let otp = boxes;
  if (boxes.length < 4) {
    otp = q("input").filter((e) => vis(e) && e.id !== "txtu" && e.id !== "txtp" && !skip.includes((e.type || "").toLowerCase())
      && /otp|totp/i.test(`${e.id || ""} ${e.name || ""} ${e.placeholder || ""} ${e.getAttribute("tg-nm") || ""} ${e.getAttribute("autocomplete") || ""}`));
  }
  otp.forEach((e, i) => e.setAttribute("data-pw-otp", String(i)));
  const err = q(".text-danger, .error, .errormsg, .alert-danger, #errmsg, [id*='lblmsg' i], [id*='lblerr' i], [id*='error' i]").filter(vis)
    .map((e) => (e.innerText || "").replace(/\s+/g, " ").trim()).filter(Boolean).join(" | ").slice(0, 300);
  const body = (document.body && document.body.innerText) || "";
  return {
    path: location.pathname,
    hasLoginForm: vis(document.querySelector("#txtu")) && vis(document.querySelector("#txtp")),
    otpCount: otp.length,
    otpMode: boxes.length >= 4 ? "boxes" : "single",
    captcha: q("iframe[src*='recaptcha' i], iframe[src*='captcha' i], .g-recaptcha, img[src*='captcha' i], input[id*='captcha' i], input[name*='captcha' i], [id*='captcha' i]").some(vis),
    errorText: err,
    deviceText: /device\s*(verification|binding|registration)|verify\s*(your\s*)?(device|identity)|new\s*device|register\s*this\s*(device|browser)|security\s*question/i.test(body.slice(0, 3000)),
    loggedInMarker: !!document.querySelector("#dropdownMenuButton1"),
  };
}

function inPageMarkSubmit(patternSource) {
  const re = new RegExp(patternSource, "i");
  document.querySelectorAll("[data-pw-submit]").forEach((e) => e.removeAttribute("data-pw-submit"));
  const vis = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none"; };
  const label = (e) => (((e.tagName === "INPUT" ? (e.value || e.alt || "") : (e.innerText || e.textContent || "")) + "").replace(/\s+/g, " ").trim());
  const cands = Array.from(document.querySelectorAll("button, input[type=submit], input[type=button], input[type=image], a, [role=button]")).filter(vis);
  let hit = cands.find((e) => re.test(label(e)));
  if (!hit) {
    const subs = cands.filter((e) => (e.tagName === "INPUT" || e.tagName === "BUTTON") && (e.type || "").toLowerCase() === "submit");
    if (subs.length === 1) hit = subs[0];
  }
  if (!hit) return null;
  hit.setAttribute("data-pw-submit", "1");
  return label(hit).slice(0, 40) || "submit";
}

function inPageReadOptions() {
  const s = document.querySelector("select#drpAccount");
  if (!s) return null;
  return Array.from(s.options).map((o) => ({ value: o.value || "", text: (o.text || "").replace(/\s+/g, " ").trim() }));
}

function inPageContentReady(kind) {
  const t = (document.body && document.body.innerText) || "";
  if (kind === "portfolio") return document.querySelectorAll("#p_details table#gridSource tr[id^=tr]").length > 0 || /no\s+(records?|data|holdings?|stocks?)\s/i.test(t);
  if (kind === "demat") return /allocated\s*qty/i.test(t) && document.querySelectorAll("table tr").length > 2;
  if (kind === "funds") return /cash\s*allocation/i.test(t) && /current\s*cash\s*limit/i.test(t);
  return true;
}

const SWITCH_DIALOG_JS = "TINY.box.show({'handler':trade,'pageCode':'selectmdp','MsgTitle':'Select <span>Account</span>','close':1,'width':700,'postData':'forlogin=1'})";
const SWITCH_SELECT_JS = "CallMDP(trade,'frmtiny')";

const LOGIN_SUBMIT_RE = "^(log\\s*in|login|sign\\s*in|submit|continue|proceed|go)$";
const OTP_SUBMIT_RE = "^(submit|verify|validate|continue|proceed|confirm|login|log\\s*in|ok)$";

// ── Client ───────────────────────────────────────────────────────────

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));
const fpOf = (c) => crypto.createHash("sha256").update(JSON.stringify([c?.userId, c?.password, c?.totpSecret])).digest("hex").slice(0, 16);
const isNavRace = (e) => /context was destroyed|navigating|navigation|frame was detached|Target (page, context or browser has been )?closed/i.test(String(e?.message || e));

/**
 * @param {object} o
 * @param {object|Function} o.creds        {userId,password,totpSecret} (or a getter, re-read on every call)
 * @param {Function} [o.getBrowser]        async () => ({browser, remote?}); default: shared browser via browser-connect
 * @param {string}  [o.statePath]          Playwright storageState (0600), default logs/pins-web-state.json
 * @param {string}  [o.metaPath]           login bookkeeping, default logs/pins-web-meta.json
 * @param {string}  [o.lockPath]           cross-process lock, default logs/web-login.lock
 */
export function createPinsWebClient({
  creds, env = process.env, pw: injectedPw, getBrowser,
  debugDir = path.resolve(HERE, "../logs"),
  statePath = path.join(debugDir, "pins-web-state.json"),
  metaPath = path.join(path.dirname(statePath), "pins-web-meta.json"),
  lockPath = path.join(path.dirname(statePath), "web-login.lock"),
  headless = true,
  log = (m) => console.error(`[pins-web] ${m}`),
  now = () => Date.now(), sleep = sleepReal,
  cachedFn = realCached, cacheTtlMs = 45_000,
  collectDescription = collectPageDescription,
  maxLoginsPer24h = 6, backoffBaseMs = 15 * 60_000, backoffMaxMs = 2 * 60 * 60_000,
  lockWaitMs = 240_000, lockPollMs = 500, lockStaleMs = 180_000,
  loginTimeoutMs = 90_000, pageTimeoutMs = 30_000, verifiedRecencyMs = 6 * 60 * 60_000,
} = {}) {
  const getCreds = () => (typeof creds === "function" ? creds() : creds) || {};
  const isHeadless = () => (typeof headless === "function" ? headless() : headless);
  const pinsAccountEnv = () => digits(env.ICICI_WEB_PINS_ACCOUNT) || null;
  const inflight = new Map();
  let queue = Promise.resolve(); // one browser session at a time per process
  const iso = (t) => (t ? new Date(t).toISOString() : null);
  const isConfigured = () => { const c = getCreds(); return !!(c.userId && c.password && c.totpSecret); };

  // ── persisted bookkeeping (shared by the MCP server and the container) ──
  const readMeta = () => { try { return JSON.parse(fs.readFileSync(metaPath, "utf-8")); } catch (_) { return {}; } };
  function updateMeta(mutate) {
    try {
      fs.mkdirSync(path.dirname(metaPath), { recursive: true });
      const m = readMeta();
      const before = new Set(m.loginAttempts || []);
      mutate(m);
      m.loginAttempts = [...new Set([...(m.loginAttempts || []), ...before])].filter((t) => now() - t < DAY_MS).sort((a, b) => a - b);
      fs.writeFileSync(metaPath, JSON.stringify(m, null, 2), { mode: 0o600 });
    } catch (_) { /* best effort */ }
  }
  const attempts24 = (m = readMeta()) => (m.loginAttempts || []).filter((t) => now() - t < DAY_MS);

  /** Changed credentials clear a failure/disabled state (the user fixed .env). */
  function normalizeMeta() {
    const m = readMeta();
    const cur = fpOf(getCreds());
    if (m.fp && m.fp !== cur && (m.disabledReason || m.failures)) {
      updateMeta((x) => { x.disabledReason = null; x.failures = 0; x.nextAllowedAttemptAt = null; x.lastError = null; });
      return readMeta();
    }
    return m;
  }

  /** Returns null when a website login may proceed, else throws a coded error. `reserve` keeps N logins for on-demand use. */
  function checkGate({ reserve = 0 } = {}) {
    const m = normalizeMeta();
    if (m.disabledReason) throw new PinsWebError(`website login disabled: ${m.disabledReason}`, "LOGIN_DISABLED");
    if (m.nextAllowedAttemptAt && now() < m.nextAllowedAttemptAt) {
      throw new PinsWebError(`waiting after a failed website login (${m.lastError || "error"}); next attempt allowed after ${iso(m.nextAllowedAttemptAt)}`, "LOGIN_BACKOFF", { nextAllowedAttemptAt: iso(m.nextAllowedAttemptAt) });
    }
    const att = attempts24(m);
    const cap = Math.max(0, maxLoginsPer24h - reserve);
    if (att.length >= cap) {
      const until = att[Math.max(0, att.length - cap)] + DAY_MS;
      throw new PinsWebError(`rate guard: ${att.length} website logins in the last 24h (cap ${cap}${reserve ? `, ${reserve} reserved for on-demand use` : ""}); next allowed after ${iso(until)}`, "LOGIN_RATE_LIMIT", { nextAllowedAttemptAt: iso(until) });
    }
  }
  function recordFailure(e) {
    const cred = e instanceof LoginCredentialError;
    updateMeta((m) => {
      m.failures = (m.failures || 0) + 1; m.fp = fpOf(getCreds()); m.lastError = `${e.code || "ERROR"}: ${String(e.message).slice(0, 250)}`;
      m.nextAllowedAttemptAt = now() + Math.min(backoffBaseMs * 2 ** (m.failures - 1), backoffMaxMs);
      m.accountSelected = false;
      if (cred) m.disabledReason = `credentials rejected by ICICI (${String(e.message).slice(0, 200)}); fix BREEZE_USER_ID/PASSWORD/TOTP in .env`;
    });
    log(`website login FAILED (${e.code}): ${e.message}${cred ? " - disabled until credentials change" : ""}`);
  }
  function recordSuccess() {
    updateMeta((m) => { m.failures = 0; m.nextAllowedAttemptAt = null; m.lastError = null; m.disabledReason = null; m.lastLoginAt = now(); m.lastVerifiedAt = now(); m.fp = fpOf(getCreds()); });
  }

  // ── cross-process lock (separate from login.lock so Breeze logins are never blocked) ──
  async function acquireLock() {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const deadline = now() + lockWaitMs;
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
        if (now() - at > lockStaleMs) { log("web login lock is stale; taking over"); try { fs.unlinkSync(lockPath); } catch (_) {} continue; }
        if (now() > deadline) throw new PinsWebError("timed out waiting for the website login lock held by another process", "LOCK_TIMEOUT");
        await sleep(lockPollMs);
      }
    }
  }

  // ── storage state ──
  function loadState() {
    try {
      const s = JSON.parse(fs.readFileSync(statePath, "utf-8"));
      return s && Array.isArray(s.cookies) && s.cookies.length ? s : null;
    } catch (_) { return null; }
  }
  async function saveState(context) {
    try {
      const s = await context.storageState();
      if (!s?.cookies?.length) return false;
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(statePath, JSON.stringify(s), { mode: 0o600 });
      try { fs.chmodSync(statePath, 0o600); } catch (_) {}
      return true;
    } catch (e) { log(`could not save storage state: ${e.message}`); return false; }
  }

  // ── browser plumbing ──
  async function defaultGetBrowser() {
    let pw = injectedPw;
    if (!pw) try { pw = await import("playwright"); }
    catch (_) { throw new PinsWebError("playwright is not installed. Run `npm install playwright && npx playwright install chromium`.", "PLAYWRIGHT_MISSING"); }
    const ns = String(env.BREEZE_CHROMIUM_NO_SANDBOX ?? "").trim().toLowerCase();
    const launchOpts = { headless: isHeadless(), args: ["--disable-dev-shm-usage"] };
    if (/^(1|true|yes|on)$/.test(ns)) { launchOpts.chromiumSandbox = false; launchOpts.args.push("--no-sandbox"); }
    else if (/^(0|false|no|off)$/.test(ns)) launchOpts.chromiumSandbox = true;
    return openBrowser({ pw, ws: isHeadless() ? resolveBrowserWs(env) : null, launchOpts, log, makeError: (m, c) => new PinsWebError(m, c) });
  }

  const safeEval = async (page, fn, arg) => {
    try { return await page.evaluate(fn, arg); }
    catch (e) { if (isNavRace(e)) return null; throw e; }
  };
  /** Page snapshot; retries a few times when a client-side redirect races the evaluate. */
  const pageState = async (page) => {
    for (let i = 0; i < 4; i++) { const st = await safeEval(page, inPageState); if (st) return st; await sleep(500); }
    return null;
  };

  async function safeGoto(page, url) {
    assertSafeUrl(url);
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: pageTimeoutMs });
  }

  /** Run fn({page, context, guard}) inside a fresh context seeded from the saved storage state. */
  async function withPage(fn) {
    const br = await (getBrowser || defaultGetBrowser)();
    const browser = br.browser || br;
    let context;
    try {
      const st = loadState();
      context = await browser.newContext(st ? { storageState: st } : {});
      const guard = { blocked: 0 };
      // Abort any top-level navigation to an order/trade/... path (XHRs of the site itself are left alone).
      await context.route((u) => { try { return isBlockedUrl(typeof u === "string" ? u : u.href); } catch (_) { return false; } }, (route) => {
        try {
          if (route.request().isNavigationRequest()) { guard.blocked++; log(`blocked navigation to ${new URL(route.request().url()).pathname}`); return route.abort(); }
          return route.continue();
        } catch (_) { return route.continue().catch(() => {}); }
      });
      const page = await context.newPage();
      page.setDefaultTimeout?.(20_000);
      return await fn({ page, context, guard });
    } finally {
      try { await context?.close(); } catch (_) {}
      try { await browser?.close(); } catch (_) {}
    }
  }

  const serialize = (job) => { const p = queue.then(job, job); queue = p.catch(() => {}); return p; };

  // ── login ──
  async function describeAndWrite(page, stage) {
    try {
      const desc = await collectDescription(page);
      const file = writeDiscoverFile(debugDir, `pinsweb-${stage}`, desc);
      log(`discover report written: ${file}`);
      return file;
    } catch (e) { log(`could not write discover report (${stage}): ${e.message}`); return null; }
  }
  const unexpected = async (page, stage, message, code) => {
    const file = await describeAndWrite(page, stage);
    return new PinsWebError(`${message}${file ? ` Sanitized page report: ${file}` : ""}`, code, { discoverPath: file });
  };

  const pollSnapshot = async (page, ms, pred) => {
    const until = now() + ms;
    let snap = null;
    do {
      snap = await safeEval(page, inPageLoginSnapshot);
      if (snap && pred(snap, classifyLoginSnapshot(snap))) return snap;
      await sleep(500);
    } while (now() < until);
    return snap;
  };

  /** The login + OTP flow on a fresh page. Resolves when a logged-in page is reached. */
  async function loginFlow(page, guard, { discover }) {
    const c = getCreds();
    const discovered = [];
    log(`opening website login page (user ${maskUserId(c.userId)})`);
    await safeGoto(page, LOGIN_URL);
    let snap = await pollSnapshot(page, 20_000, (s, k) => k !== "unknown" && (s.hasLoginForm || k === "logged_in" || k === "captcha"));
    let kind = classifyLoginSnapshot(snap);
    if (kind === "logged_in") return { discovered };
    if (discover) discovered.push(await describeAndWrite(page, "login"));
    if (kind === "captcha") throw await unexpected(page, "captcha", "a CAPTCHA is shown on the login page; cannot continue automatically.", "CAPTCHA_REQUIRED");
    if (!snap?.hasLoginForm) throw await unexpected(page, "login-page", "login page structure changed (#txtu/#txtp not visible).", "LOGIN_PAGE_CHANGED");

    await page.check("#rdouid").catch(() => {});
    await page.fill("#txtu", c.userId);
    await page.fill("#txtp", c.password);
    const clicked = await safeEval(page, inPageMarkSubmit, LOGIN_SUBMIT_RE);
    if (clicked) await page.click("[data-pw-submit]", { noWaitAfter: true });
    else await page.press("#txtp", "Enter");
    log(`credentials submitted (${clicked ? `clicked "${clicked}"` : "pressed Enter"})`);

    const started = now();
    const blockedBefore = guard.blocked;
    const result = (s, k) => k === "logged_in" || guard.blocked > blockedBefore || k === "otp" || k === "captcha" || k === "device" || (k === "error" && now() - started > 1500) || (k === "unknown" && now() - started > 10_000);
    snap = await pollSnapshot(page, 30_000, result);
    kind = guard.blocked > blockedBefore ? "logged_in" : classifyLoginSnapshot(snap);
    if (kind === "error") {
      if (looksLikeCredentialError(snap.errorText)) throw new LoginCredentialError(`ICICI rejected website credentials: ${snap.errorText}`);
      throw await unexpected(page, "error", `website login error: ${snap.errorText}.`, "LOGIN_ERROR");
    }
    if (kind === "captcha") throw await unexpected(page, "captcha", "a CAPTCHA appeared after submitting credentials.", "CAPTCHA_REQUIRED");
    if (kind === "device") throw await unexpected(page, "device", "ICICI is asking for a device/identity verification step.", "DEVICE_VERIFICATION_REQUIRED");
    if (kind === "login_form" || kind === "unknown") throw await unexpected(page, "after-password", "no progress after submitting credentials (unknown page after the password step).", "LOGIN_UNEXPECTED_STEP");
    if (kind === "logged_in") return { discovered };

    // OTP / TOTP step.
    if (discover) discovered.push(await describeAndWrite(page, "otp"));
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (secondsRemaining(now()) < 5) { log("waiting for next TOTP window"); await sleep((secondsRemaining(now()) + 1) * 1000); }
      const code = totp(c.totpSecret, now());
      snap = await safeEval(page, inPageLoginSnapshot);
      if (!snap || !snap.otpCount) throw await unexpected(page, "otp-missing", "OTP inputs disappeared before they could be filled.", "OTP_FIELD_MISSING");
      if (snap.otpMode === "boxes" && snap.otpCount >= 6) for (let i = 0; i < 6; i++) await page.fill(`[data-pw-otp="${i}"]`, code[i]);
      else await page.fill('[data-pw-otp="0"]', code);
      await sleep(1500); // many OTP UIs auto-submit after the last digit
      snap = await safeEval(page, inPageLoginSnapshot);
      if (snap && classifyLoginSnapshot(snap) === "otp" && !snap.errorText) {
        const label = await safeEval(page, inPageMarkSubmit, OTP_SUBMIT_RE);
        if (label) await page.click("[data-pw-submit]", { noWaitAfter: true }).catch(() => {});
        else await page.press(`[data-pw-otp="${Math.max(0, snap.otpCount - 1)}"]`, "Enter").catch(() => {});
        log(`OTP submitted (attempt ${attempt}${label ? `, clicked "${label}"` : ", pressed Enter"})`);
      } else log(`OTP submitted (attempt ${attempt}, auto-submitted)`);
      const t0 = now(); const b0 = guard.blocked;
      snap = await pollSnapshot(page, 30_000, (s, k) => k === "logged_in" || guard.blocked > b0 || k === "captcha" || k === "device" || (k === "otp" && !!s.errorText) || (k === "error") || (k === "unknown" && now() - t0 > 10_000));
      kind = guard.blocked > b0 ? "logged_in" : classifyLoginSnapshot(snap);
      if (kind === "logged_in") { if (discover) discovered.push(await describeAndWrite(page, "after")); return { discovered }; }
      if (kind === "captcha") throw await unexpected(page, "captcha", "a CAPTCHA appeared after the OTP step.", "CAPTCHA_REQUIRED");
      if (kind === "device") throw await unexpected(page, "device", "ICICI is asking for a device/identity verification step after OTP.", "DEVICE_VERIFICATION_REQUIRED");
      if (kind === "otp" || kind === "error") {
        const text = snap.errorText || "";
        if (kind === "error" && looksLikeCredentialError(text) && !looksLikeOtpError(text)) throw new LoginCredentialError(`ICICI rejected website login: ${text}`);
        if (attempt === 1 && (!text || looksLikeOtpError(text))) { log(`OTP not accepted${text ? ` (${text})` : ""}; retrying once in the next window`); await sleep((secondsRemaining(now()) + 1) * 1000); continue; }
        throw new PinsWebError(`OTP rejected${text ? `: ${text}` : ""}`, "OTP_REJECTED");
      }
      throw await unexpected(page, "after-otp", "unknown page after the OTP step.", "LOGIN_UNEXPECTED_STEP");
    }
    throw new PinsWebError("OTP rejected twice", "OTP_REJECTED");
  }

  /**
   * Gate -> lock -> (adopt a login another process just did) -> real login -> persist state.
   * `discover` runs the flow, writes sanitized reports and persists NOTHING (not counted toward limits).
   */
  async function doLogin(page, context, guard, { opStartedAt, targetUrl, reserve = 0, discover = false }) {
    if (!isConfigured()) throw new PinsWebError("website login needs BREEZE_USER_ID, BREEZE_PASSWORD and BREEZE_TOTP_SECRET", "NOT_CONFIGURED");
    if (!discover) checkGate({ reserve });
    const release = await acquireLock();
    try {
      const m = readMeta();
      if (!discover && m.lastLoginAt && m.lastLoginAt >= opStartedAt) { // another process logged in while we waited
        const st = loadState();
        if (st) {
          await context.addCookies(st.cookies);
          await safeGoto(page, targetUrl);
          if (!detectLoggedOut(await pageState(page))) { log("adopted a website login done by another process"); return { adopted: true }; }
        }
      }
      if (!discover) { checkGate({ reserve }); updateMeta((x) => { x.loginAttempts = [...(x.loginAttempts || []), now()]; }); }
      let timer, out;
      try {
        const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new PinsWebError(`website login timed out after ${loginTimeoutMs}ms`, "LOGIN_TIMEOUT")), loginTimeoutMs); });
        out = await Promise.race([loginFlow(page, guard, { discover }), timeout]);
      } catch (e) {
        if (!discover && !["LOCK_TIMEOUT", "URL_BLOCKED"].includes(e.code)) recordFailure(e);
        throw e;
      } finally { clearTimeout(timer); }
      if (!discover) { await saveState(context); recordSuccess(); log("website login OK; storage state saved"); }
      return { adopted: false, ...out };
    } finally { release(); }
  }

  // ── session establishment ──
  async function ensureSession(page, context, guard, url, { allowLogin = true, force = false, reserve = 0, discover = false, opStartedAt }) {
    await safeGoto(page, url);
    let st = await pageState(page);
    if (!force && !discover && !detectLoggedOut(st)) { updateMeta((m) => { m.lastVerifiedAt = now(); }); return { loggedIn: true, loggedInNow: false }; }
    if (!allowLogin) { updateMeta((m) => { m.accountSelected = false; }); return { loggedIn: false }; }
    const r = await doLogin(page, context, guard, { opStartedAt, targetUrl: url, reserve, discover });
    if (discover) return { loggedIn: false, discovered: r.discovered };
    await safeGoto(page, url);
    st = await pageState(page);
    if (detectLoggedOut(st)) throw new PinsWebError("logged in but the data page still redirects to login", "LOGIN_NOT_ESTABLISHED");
    return { loggedIn: true, loggedInNow: true };
  }

  async function waitForHeader(page, ms = 10_000) {
    const until = now() + ms;
    let st = await pageState(page);
    while (!st?.header && now() < until) { await sleep(500); st = await pageState(page); }
    return st;
  }

  async function switchToPins(page, targetUrl) {
    log("opening the account switcher");
    await safeEval(page, SWITCH_DIALOG_JS);
    let options = null;
    for (const until = now() + 15_000; now() < until;) {
      options = await safeEval(page, inPageReadOptions);
      if (options && options.length) break;
      await sleep(500);
    }
    if (!options || !options.length) throw new PinsWebError("account switcher dialog (select#drpAccount) did not appear", "ACCOUNT_SWITCH_FAILED");
    const pick = pickPinsOption(options, { envAccount: pinsAccountEnv() });
    log(`selecting PINS account ${maskAccount(pick.account)} (${pick.type || "?"})`);
    await page.selectOption("select#drpAccount", pick.value);
    try { await page.evaluate(SWITCH_SELECT_JS); } catch (e) { if (!isNavRace(e)) throw e; }
    let st = null;
    for (const until = now() + 25_000; now() < until;) {
      await sleep(500);
      st = await pageState(page);
      if (headerShowsAccount(st?.header, pick.account)) break;
    }
    if (!headerShowsAccount(st?.header, pick.account)) throw new PinsWebError(`account switch did not take effect (header does not show ${maskAccount(pick.account)})`, "ACCOUNT_SWITCH_FAILED");
    updateMeta((m) => { m.accountSelected = true; m.pinsAccountNo = pick.account; m.pinsDemat = pick.demat; m.accountSelectedAt = now(); });
    await safeGoto(page, targetUrl); // fresh load without the dialog
    return pick.account;
  }

  /** Make sure the header shows the PINS account (switching if needed). Returns the PINS trading account number. */
  async function ensurePins(page, targetUrl) {
    const known = pinsAccountEnv() || readMeta().pinsAccountNo || null;
    let st = await waitForHeader(page);
    if (!st?.header) throw new PinsWebError("logged-in header (#dropdownMenuButton1) not found; page layout changed or session invalid", "SESSION_INVALID");
    if (known && headerShowsAccount(st.header, known)) { updateMeta((m) => { m.accountSelected = true; m.pinsAccountNo = known; }); return known; }
    const acct = await switchToPins(page, targetUrl);
    st = await waitForHeader(page);
    if (!headerShowsAccount(st?.header, acct)) throw new PinsWebError("PINS account not selected after switch", "ACCOUNT_SWITCH_FAILED");
    return acct;
  }

  async function readData(page, spec) {
    for (const until = now() + pageTimeoutMs; now() < until;) {
      const ready = await safeEval(page, inPageContentReady, spec.ready);
      if (ready) break;
      await sleep(500);
    }
    await sleep(400);
    return page.content();
  }

  // ── operations ──
  async function runOp(op, { force = false, reserve = 0 } = {}) {
    const spec = DATA_PAGES[op];
    if (!spec) throw new PinsWebError(`unknown operation ${op}`, "BAD_OPERATION");
    if (!isConfigured() && !loadState()) throw new PinsWebError("PINS website access needs BREEZE_USER_ID, BREEZE_PASSWORD and BREEZE_TOTP_SECRET (the same credentials as Breeze auto-login)", "NOT_CONFIGURED");
    updateMeta((m) => { m.lastUsedAt = now(); });
    const opStartedAt = now();
    return serialize(() => withPage(async ({ page, context, guard }) => {
      await ensureSession(page, context, guard, spec.url, { force, reserve, opStartedAt });
      const acct = await ensurePins(page, spec.url);
      const html = await readData(page, spec);
      const st = await pageState(page);
      if (detectLoggedOut(st)) throw new PinsWebError("session expired while loading the page", "SESSION_INVALID");
      if (!headerShowsAccount(st?.header, acct)) throw new PinsWebError("refusing to return data: the PINS account is not the selected account on the loaded page", "PINS_NOT_SELECTED");
      const parsed = spec.parse(html);
      await saveState(context);
      return { source: "website", account: "pins", trading_account: maskAccount(acct), fetched_at: iso(now()), ...parsed };
    }));
  }

  const makeOp = (name) => ({ refresh = false } = {}) => {
    const key = `${name}${refresh ? ":refresh" : ""}`;
    if (inflight.has(key)) return inflight.get(key); // single-flight per operation
    const p = cachedFn("pinsweb", [name], refresh ? 0 : cacheTtlMs, () => runOp(name)).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  };

  /** Ensure a logged-in + PINS-selected session (logs in only if needed). */
  function login({ force = false, discover = false } = {}) {
    if (!isConfigured()) return Promise.reject(new PinsWebError("website login needs BREEZE_USER_ID, BREEZE_PASSWORD and BREEZE_TOTP_SECRET", "NOT_CONFIGURED"));
    const opStartedAt = now();
    return serialize(() => withPage(async ({ page, context, guard }) => {
      const url = DATA_PAGES.funds.url;
      const s = await ensureSession(page, context, guard, url, { force, discover, opStartedAt });
      if (discover) return { discover: true, reports: (s.discovered || []).filter(Boolean), saved: false };
      const acct = await ensurePins(page, url);
      await saveState(context);
      return { logged_in: true, logged_in_now: !!s.loggedInNow, account_selected: true, trading_account: maskAccount(acct) };
    }));
  }

  /** Live check, NEVER logs in. */
  function check() {
    return serialize(() => withPage(async ({ page, context, guard }) => {
      if (!loadState()) return { logged_in: false, reason: "no saved session" };
      const s = await ensureSession(page, context, guard, DATA_PAGES.funds.url, { allowLogin: false });
      if (!s.loggedIn) return { logged_in: false, reason: "saved session expired or invalid" };
      const st = await waitForHeader(page, 5000);
      const known = pinsAccountEnv() || readMeta().pinsAccountNo || null;
      return { logged_in: true, account_selected: known ? headerShowsAccount(st?.header, known) : null, pins_account_known: !!known, header_account: st?.header ? maskAccount(digits(st.header)) : null };
    }));
  }

  /** Keep-alive: only when a PINS tool was used in the last 24h; never counts as "use"; keeps 2 logins in reserve. */
  async function keepAlive() {
    if (!isConfigured()) return { status: "skipped", reason: "not configured" };
    const m = readMeta();
    if (!m.lastUsedAt || now() - m.lastUsedAt > DAY_MS) return { status: "skipped", reason: "no PINS tool use in the last 24h" };
    if (!loadState()) return { status: "skipped", reason: "no saved website session" };
    try {
      const opStartedAt = now();
      const r = await serialize(() => withPage(async ({ page, context, guard }) => {
        const url = DATA_PAGES.funds.url;
        const s = await ensureSession(page, context, guard, url, { reserve: 2, opStartedAt });
        await ensurePins(page, url);
        await saveState(context);
        return s;
      }));
      return { status: r.loggedInNow ? "relogged_in" : "ok" };
    } catch (e) { log(`keep-alive: ${pinsErrText(e)}`); return { status: "failed", code: e.code, message: String(e.message).slice(0, 200) }; }
  }

  function status() {
    const m = normalizeMeta();
    const hasState = !!loadState();
    const recent = !!m.lastVerifiedAt && now() - m.lastVerifiedAt < verifiedRecencyMs;
    return {
      configured: isConfigured(),
      logged_in: !hasState ? false : (recent ? true : null),
      last_verified_at: iso(m.lastVerifiedAt),
      last_login_at: iso(m.lastLoginAt),
      last_error: m.lastError || null,
      logins_last_24h: attempts24(m).length,
      max_logins_per_24h: maxLoginsPer24h,
      next_allowed_attempt_at: m.nextAllowedAttemptAt && now() < m.nextAllowedAttemptAt ? iso(m.nextAllowedAttemptAt) : null,
      disabled_reason: m.disabledReason || null,
      account_selected: !!m.accountSelected,
      pins_account: maskAccount(pinsAccountEnv() || m.pinsAccountNo),
      last_used_at: iso(m.lastUsedAt),
      state_file: hasState,
    };
  }

  return {
    portfolio: makeOp("portfolio"), demat: makeOp("demat"), funds: makeOp("funds"),
    login, check, keepAlive, status, isConfigured,
    _internals: { readMeta, loadState, checkGate },
  };
}
