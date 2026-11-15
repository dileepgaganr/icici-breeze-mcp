import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { totp } from "../src/totp.js";
import {
  createPinsWebClient, assertSafeUrl, isBlockedUrl, pickPinsOption, detectLoggedOut, headerShowsAccount,
  classifyLoginSnapshot, parseAccountOption, webKeepAliveMinutes, pinsErrText, DATA_PAGES, BLOCKED_PATH_RE,
} from "../src/pins-web.js";

const FX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const fx = (n) => fs.readFileSync(path.join(FX, n), "utf8");
const TOTP = "GEZDGNBVGY3TQOJQ";
const CREDS = { userId: "u1", password: "p1", totpSecret: TOTP };
const PINS = "7500012345", NONPINS = "7510067890";
const OPTIONS = [
  { value: "", text: "-- Select --" },
  { value: `IN300000-10000013-${PINS}-NRO`, text: "PINS NRO" },
  { value: `IN300000-10000012-${NONPINS}-NPNRO`, text: "Non-PINS NRO" },
];

// ── pure helpers ─────────────────────────────────────────────────────

test("URL guard: order/trade/transfer/allocate/pledge pages are blocked; the three data pages are allowed", () => {
  for (const p of ["/trading/equity/orderbook", "/trading/equity/placeorder", "/trading/equity/Pledge", "/trading/transfer/funds", "/trading/equity/allocate", "/Trading/Equity/SquareOff", "/trading/eatm", "/trading/payout", "/trading/equity/trade"]) {
    assert.throws(() => assertSafeUrl(`https://secure.icicidirect.com${p}`), (e) => e.code === "URL_BLOCKED", p);
    assert.equal(isBlockedUrl(`https://secure.icicidirect.com${p}`), true);
  }
  for (const d of Object.values(DATA_PAGES)) assert.equal(assertSafeUrl(d.url), d.url);
  assert.equal(isBlockedUrl("https://secure.icicidirect.com/trading/equity/limit/"), false);
  assert.equal(isBlockedUrl("https://secure.icicidirect.com/trading/equity/dematallocation"), false); // case-insensitive allow
  assert.doesNotThrow(() => assertSafeUrl("https://secure.icicidirect.com/customer/login"));
  assert.throws(() => assertSafeUrl("https://evil.example.com/trading/equity/limit"), (e) => e.code === "URL_BLOCKED");
  assert.throws(() => assertSafeUrl("not a url"), (e) => e.code === "URL_BLOCKED");
  assert.ok(BLOCKED_PATH_RE.test("/x/PlaceOrder"));
});

test("pickPinsOption: env override, 750/650 rule, ambiguity and not-found errors", () => {
  assert.equal(pickPinsOption(OPTIONS).account, PINS);
  assert.equal(pickPinsOption(OPTIONS).demat, "IN300000-10000013");
  assert.equal(pickPinsOption(OPTIONS, { envAccount: PINS }).value, `IN300000-10000013-${PINS}-NRO`);
  // env wins even over the 750 rule (explicit choice of the other account)
  assert.equal(pickPinsOption(OPTIONS, { envAccount: NONPINS }).account, NONPINS);
  const nre = [...OPTIONS, { value: "IN300000-10000014-6500012345-NRE", text: "PINS NRE" }];
  assert.throws(() => pickPinsOption(nre), (e) => e.code === "PINS_ACCOUNT_AMBIGUOUS" && !e.message.includes(PINS)); // masked
  assert.equal(pickPinsOption(nre, { envAccount: "6500012345" }).account, "6500012345");
  assert.throws(() => pickPinsOption(OPTIONS, { envAccount: "9999999999" }), (e) => e.code === "PINS_ACCOUNT_NOT_FOUND");
  assert.throws(() => pickPinsOption(OPTIONS.filter((o) => !o.value.includes(PINS))), (e) => e.code === "PINS_ACCOUNT_NOT_FOUND");
  assert.deepEqual(parseAccountOption(`IN300000-10000012-${NONPINS}-NPNRO`), { demat: "IN300000-10000012", account: NONPINS, type: "NPNRO" });
  assert.equal(parseAccountOption(""), null);
});

test("logged-out detection and header/account matching", () => {
  assert.equal(detectLoggedOut({ url: "https://secure.icicidirect.com/customer/login?ReturnUrl=%2f", hasLoginForm: false }), true);
  assert.equal(detectLoggedOut({ path: "/trading/equity/limit", hasLoginForm: true }), true);
  assert.equal(detectLoggedOut({ url: "https://secure.icicidirect.com/trading/equity/limit", hasLoginForm: false, header: "DG 7500012345" }), false);
  assert.equal(detectLoggedOut(null), true);
  assert.equal(headerShowsAccount("DG 7500012345", PINS), true);
  assert.equal(headerShowsAccount("DG 7510067890", PINS), false);
  assert.equal(headerShowsAccount(null, PINS), false);
  assert.equal(headerShowsAccount("DG 7500012345", null), false);
});

test("classifyLoginSnapshot + webKeepAliveMinutes", () => {
  const base = { path: "/customer/login", hasLoginForm: false, otpCount: 0, captcha: false, errorText: "", deviceText: false, loggedInMarker: false };
  assert.equal(classifyLoginSnapshot({ ...base, hasLoginForm: true }), "login_form");
  assert.equal(classifyLoginSnapshot({ ...base, otpCount: 6 }), "otp");
  assert.equal(classifyLoginSnapshot({ ...base, otpCount: 6, errorText: "Invalid OTP" }), "otp");
  assert.equal(classifyLoginSnapshot({ ...base, hasLoginForm: true, errorText: "Invalid password" }), "error");
  assert.equal(classifyLoginSnapshot({ ...base, hasLoginForm: true, captcha: true }), "captcha");
  assert.equal(classifyLoginSnapshot({ ...base, deviceText: true }), "device");
  assert.equal(classifyLoginSnapshot({ ...base, path: "/trading/home", loggedInMarker: true }), "logged_in");
  assert.equal(classifyLoginSnapshot(base), "unknown");
  assert.equal(webKeepAliveMinutes({}), 120);
  assert.equal(webKeepAliveMinutes({ ICICI_WEB_KEEPALIVE_MINUTES: "0" }), 0);
  assert.equal(webKeepAliveMinutes({ ICICI_WEB_KEEPALIVE_MINUTES: "45" }), 45);
  assert.equal(webKeepAliveMinutes({ ICICI_WEB_KEEPALIVE_MINUTES: "x" }), 120);
});

// ── fake ICICI website + Playwright objects ──────────────────────────

function makeSite(o = {}) {
  const site = {
    sessions: new Map(),        // cookie -> {selected}
    validCookies: new Set(),    // cookies the "server" still accepts
    logins: 0, gotos: [], clicks: [], selects: [], dialogs: 0, contexts: 0, closedContexts: 0, closedBrowsers: 0, pagesOpened: 0,
    options: OPTIONS, captcha: false, rejectCreds: false, deviceStep: false, otpAutoSubmit: false, noSwitchEffect: false,
    clock: { t: 1_700_000_000_000 }, ...o,
  };
  const dataHtml = (p) => {
    const l = p.toLowerCase();
    return l.endsWith("portfoliodetail") ? fx("pins-portfolio.html") : l.endsWith("dematallocation") ? fx("pins-demat.html") : fx("pins-limits.html");
  };
  class Page {
    constructor(ctx) { this.ctx = ctx; this.screen = "blank"; this.path = "/"; this.otp = []; this.err = ""; this.dialog = false; this.sel = null; this.keyboard = {}; }
    setDefaultTimeout() {}
    url() { return `https://secure.icicidirect.com${this.path}`; }
    async goto(url) {
      site.gotos.push(url);
      const u = new URL(url);
      this.path = u.pathname; this.dialog = false;
      const sess = this.ctx.cookie && site.validCookies.has(this.ctx.cookie) ? site.sessions.get(this.ctx.cookie) : null;
      if (/customer\/login/i.test(u.pathname)) this.screen = sess ? "home" : "login";
      else if (!sess) { this.screen = "login"; this.path = "/customer/login"; }
      else this.screen = "data";
    }
    get session() { return this.ctx.cookie ? site.sessions.get(this.ctx.cookie) : null; }
    async check() {}
    async fill(sel, v) {
      if (sel === "#txtu") this.u = v; else if (sel === "#txtp") this.p = v;
      else { const m = sel.match(/data-pw-otp="(\d+)"/); if (m) this.otp[Number(m[1])] = v; else throw new Error(`fill unknown ${sel}`); }
      if (site.otpAutoSubmit && this.screen === "otp" && this.otp.filter(Boolean).length >= 6) this.submit();
    }
    async click(sel) { site.clicks.push(sel); assert.equal(sel, "[data-pw-submit]", `unexpected click ${sel}`); this.submit(); }
    async press(sel, key) { site.clicks.push(`${sel}:${key}`); this.submit(); }
    submit() {
      if (this.screen === "login") {
        if (site.captcha) { return; }
        if (site.rejectCreds) { this.err = "Invalid user id or password"; return; }
        this.screen = "otp"; this.err = "";
      } else if (this.screen === "otp") {
        const expect = totp(TOTP, site.clock.t);
        if (this.otp.join("") !== expect) { this.err = "Invalid OTP"; this.otp = []; return; }
        if (site.deviceStep) { this.screen = "device"; return; }
        const c = `sess-${++site.logins}`;
        this.ctx.cookie = c; site.validCookies.add(c); site.sessions.set(c, { selected: NONPINS });
        this.screen = "home"; this.path = "/trading/home";
      }
    }
    async selectOption(sel, value) { assert.equal(sel, "select#drpAccount"); site.selects.push(value); this.chosen = value; }
    async content() { return this.screen === "data" ? dataHtml(this.path) : "<html></html>"; }
    async evaluate(fn, arg) {
      if (typeof fn === "string") {
        if (fn.startsWith("TINY.box.show")) { site.dialogs++; this.dialog = true; return; }
        if (fn.startsWith("CallMDP")) {
          const a = parseAccountOption(this.chosen);
          if (!site.noSwitchEffect && this.session) this.session.selected = a.account;
          this.dialog = false; return;
        }
        throw new Error(`unexpected evaluate string ${fn}`);
      }
      switch (fn.name) {
        case "inPageState": {
          const loggedIn = ["data", "home"].includes(this.screen);
          return { url: this.url(), path: this.path, hasLoginForm: this.screen === "login", header: loggedIn && this.session ? `DG ${this.session.selected}` : null };
        }
        case "inPageLoginSnapshot": {
          const home = this.screen === "home" || this.screen === "data";
          return {
            path: this.path, hasLoginForm: this.screen === "login", otpCount: this.screen === "otp" ? 6 : 0, otpMode: "boxes",
            captcha: this.screen === "login" && site.captcha, errorText: this.err, deviceText: this.screen === "device", loggedInMarker: home,
          };
        }
        case "inPageMarkSubmit": return this.screen === "login" || this.screen === "otp" ? "Submit" : null;
        case "inPageReadOptions": return this.dialog ? site.options : null;
        case "inPageContentReady": return true;
        default: throw new Error(`unexpected evaluate fn ${fn.name}`);
      }
    }
  }
  class Context {
    constructor(opts) {
      site.contexts++;
      this.cookie = opts?.storageState?.cookies?.[0]?.value || null;
    }
    async route() {}
    async addCookies(c) { this.cookie = c[0]?.value || this.cookie; }
    async newPage() { site.pagesOpened++; return new Page(this); }
    async storageState() { return { cookies: this.cookie ? [{ name: "s", value: this.cookie, domain: ".icicidirect.com", path: "/" }] : [], origins: [] }; }
    async close() { site.closedContexts++; }
  }
  site.browser = { newContext: async (opts) => new Context(opts), close: async () => { site.closedBrowsers++; } };
  return site;
}

function mk(site, o = {}) {
  const dir = o.dir || fs.mkdtempSync(path.join(os.tmpdir(), "pw-"));
  const logs = [];
  const client = createPinsWebClient({
    creds: o.creds || CREDS, env: o.env || {}, debugDir: dir, getBrowser: async () => ({ browser: site.browser }),
    log: (m) => logs.push(m), now: () => site.clock.t, sleep: async (ms) => { site.clock.t += ms; },
    cachedFn: async (prefix, args, ttl, fn) => fn(), collectDescription: async () => ({ url_path: "/customer/login", title: "t", elements: [] }),
    lockWaitMs: 50, lockPollMs: 1, ...o.opts,
  });
  return { dir, client, logs, statePath: path.join(dir, "pins-web-state.json"), metaPath: path.join(dir, "pins-web-meta.json"), lockPath: path.join(dir, "web-login.lock") };
}

// ── session flow ─────────────────────────────────────────────────────

test("first call: login (6 OTP boxes) -> switch to PINS -> parse; state saved 0600; lock released; resources closed", async () => {
  const site = makeSite();
  const x = mk(site);
  const r = await x.client.portfolio();
  assert.equal(r.source, "website");
  assert.equal(r.account, "pins");
  assert.equal(r.trading_account, "***2345");
  assert.deepEqual(r.rows.map((h) => h.symbol), ["TATCOV", "HDFBAN", "ICIBAN"]);
  assert.equal(site.logins, 1);
  assert.deepEqual(site.selects, [`IN300000-10000013-${PINS}-NRO`]);
  assert.equal(site.dialogs, 1);
  assert.ok(fs.existsSync(x.statePath));
  assert.equal(fs.statSync(x.statePath).mode & 0o777, 0o600);
  assert.ok(!fs.existsSync(x.lockPath), "lock released");
  assert.equal(site.contexts, site.closedContexts);
  assert.equal(site.closedBrowsers, 1);
  // READ-ONLY: only data pages + the login page were ever navigated to; only login/OTP submit clicks happened.
  for (const g of site.gotos) assert.ok(/\/customer\/login$|\/trading\/equity\/(portfoliodetail|dematallocation|limit)$/i.test(new URL(g).pathname), g);
  assert.ok(site.clicks.every((c) => c === "[data-pw-submit]"));
  const st = x.client.status();
  assert.equal(st.logged_in, true); assert.equal(st.account_selected, true); assert.equal(st.logins_last_24h, 1);
  assert.equal(st.pins_account, "***2345"); assert.equal(st.last_error, null);
  assert.ok(!JSON.stringify(st).includes(PINS) && !JSON.stringify(x.logs).includes("p1") );
});

test("second call reuses the saved session: no login, no switcher; demat and funds parse too", async () => {
  const site = makeSite();
  const x = mk(site);
  await x.client.portfolio();
  const d = await x.client.demat();
  const f = await x.client.funds();
  assert.equal(site.logins, 1);
  assert.equal(site.dialogs, 1);
  assert.equal(d.demat_id, "IN300000-10000013");
  assert.equal(d.totals.allocated_qty, 1010);
  assert.equal(f.values.current_cash_limit, 97500);
});

test("logged-out detection: expired server session triggers exactly one re-login", async () => {
  const site = makeSite();
  const x = mk(site);
  await x.client.funds();
  site.validCookies.clear(); // server expired the session
  const r = await x.client.funds();
  assert.equal(r.values.cash_allocation, 100000);
  assert.equal(site.logins, 2);
  assert.equal(x.client.status().logins_last_24h, 2);
});

test("OTP boxes that auto-submit after the last digit are handled", async () => {
  const site = makeSite({ otpAutoSubmit: true });
  const x = mk(site);
  await x.client.funds();
  assert.equal(site.logins, 1);
});

test("single-flight: concurrent calls share one session and one login", async () => {
  const site = makeSite();
  const x = mk(site);
  const [a, b, c] = await Promise.all([x.client.portfolio(), x.client.portfolio(), x.client.portfolio()]);
  assert.equal(site.contexts, 1);
  assert.equal(site.logins, 1);
  assert.deepEqual(a, b); assert.deepEqual(b, c);
});

test("ICICI_WEB_PINS_ACCOUNT env override picks the configured option; ambiguity errors before any selection", async () => {
  const nre = [...OPTIONS, { value: "IN300000-10000014-6500012345-NRE", text: "PINS NRE" }];
  const s1 = makeSite({ options: nre });
  const x1 = mk(s1);
  await assert.rejects(() => x1.client.funds(), (e) => e.code === "PINS_ACCOUNT_AMBIGUOUS");
  assert.equal(s1.selects.length, 0);
  const s2 = makeSite({ options: nre });
  const x2 = mk(s2, { env: { ICICI_WEB_PINS_ACCOUNT: "6500012345" } });
  const r = await x2.client.funds();
  assert.equal(r.trading_account, "***2345");
  assert.deepEqual(s2.selects, ["IN300000-10000014-6500012345-NRE"]);
});

test("refuses to return data when the account switch did not take effect", async () => {
  const site = makeSite({ noSwitchEffect: true });
  const x = mk(site);
  await assert.rejects(() => x.client.portfolio(), (e) => e.code === "ACCOUNT_SWITCH_FAILED");
});

// ── failures, backoff, rate cap ──────────────────────────────────────

test("credential rejection disables website login until credentials change (no retry loop)", async () => {
  const site = makeSite({ rejectCreds: true });
  const creds = { ...CREDS };
  const x = mk(site, { creds: () => creds });
  await assert.rejects(() => x.client.funds(), (e) => e.code === "LOGIN_CREDENTIALS");
  const gotoCount = site.gotos.length;
  await assert.rejects(() => x.client.funds(), (e) => e.code === "LOGIN_DISABLED");
  assert.equal(site.clicks.length, 1);
  assert.equal(site.gotos.filter((g) => /customer\/login/.test(g)).length, 1);
  assert.match(x.client.status().disabled_reason, /credentials rejected/);
  assert.ok(site.gotos.length >= gotoCount);
  creds.password = "fixed"; site.rejectCreds = false; site.clock.t += 16 * 60_000;
  assert.equal((await x.client.funds()).source, "website"); // new creds => allowed again
  assert.equal(x.client.status().disabled_reason, null);
});

test("backoff >= 15 min after a failed login, exponential, cleared on success", async () => {
  const site = makeSite({ deviceStep: true });
  const x = mk(site);
  await assert.rejects(() => x.client.funds(), (e) => e.code === "DEVICE_VERIFICATION_REQUIRED");
  const m1 = x.client._internals.readMeta();
  assert.equal(m1.nextAllowedAttemptAt - site.clock.t <= 15 * 60_000, true);
  assert.ok(m1.nextAllowedAttemptAt - site.clock.t > 14 * 60_000);
  site.clock.t += 14 * 60_000;
  await assert.rejects(() => x.client.funds(), (e) => e.code === "LOGIN_BACKOFF");
  assert.equal(x.client.status().logins_last_24h, 1); // the backoff did not attempt a login
  site.clock.t += 2 * 60_000;
  await assert.rejects(() => x.client.funds(), (e) => e.code === "DEVICE_VERIFICATION_REQUIRED");
  const m2 = x.client._internals.readMeta();
  assert.ok(m2.nextAllowedAttemptAt - site.clock.t > 29 * 60_000); // 30 min now
  assert.equal(m2.failures, 2);
  site.deviceStep = false;
  site.clock.t = m2.nextAllowedAttemptAt + 1;
  assert.equal((await x.client.funds()).source, "website");
  const m3 = x.client._internals.readMeta();
  assert.equal(m3.failures, 0); assert.equal(m3.nextAllowedAttemptAt, null);
});

test("rate cap: max 6 website logins per 24h, persisted across client instances", async () => {
  const site = makeSite();
  const x = mk(site);
  for (let i = 0; i < 6; i++) { site.validCookies.clear(); await x.client.funds(); site.clock.t += 60_000; }
  assert.equal(site.logins, 6);
  site.validCookies.clear();
  await assert.rejects(() => x.client.funds(), (e) => e.code === "LOGIN_RATE_LIMIT" && /next allowed after/.test(e.message));
  const x2 = mk(site, { dir: x.dir }); // fresh process, same logs dir
  assert.equal(x2.client.status().logins_last_24h, 6);
  await assert.rejects(() => x2.client.funds(), (e) => e.code === "LOGIN_RATE_LIMIT");
  assert.equal(site.logins, 6);
  site.clock.t += 24 * 3_600_000;
  assert.equal((await x2.client.funds()).source, "website");
});

test("CAPTCHA: fails with a clear code, writes a sanitized discover report (no loop, no secrets)", async () => {
  const site = makeSite({ captcha: true });
  const x = mk(site);
  let reports = 0;
  const x2 = createPinsWebClient({
    creds: CREDS, env: {}, debugDir: x.dir, getBrowser: async () => ({ browser: site.browser }), log: () => {},
    now: () => site.clock.t, sleep: async (ms) => { site.clock.t += ms; }, cachedFn: async (p, a, t, fn) => fn(),
    collectDescription: async () => { reports++; return { url_path: "/customer/login", title: "Login", elements: [{ tag: "input", id: "txtp", name: "", type: "password", role: "", text: "" }] }; },
  });
  await assert.rejects(() => x2.funds(), (e) => e.code === "CAPTCHA_REQUIRED" && /discover-pinsweb-captcha-.*\.json/.test(e.message) && !!e.discoverPath);
  assert.equal(reports, 1);
  const files = fs.readdirSync(x.dir).filter((f) => f.startsWith("discover-pinsweb-"));
  assert.equal(files.length, 1);
  const body = fs.readFileSync(path.join(x.dir, files[0]), "utf8");
  assert.ok(!/p1|GEZDGNBVGY3TQOJQ|u1"/.test(body));
  assert.equal(site.clicks.length, 0); // stopped before submitting anything; no retry loop
  assert.equal(site.gotos.filter((g) => /customer\/login/.test(g)).length, 1);
});

test("not configured: clear error, no browser opened", async () => {
  const site = makeSite();
  const x = mk(site, { creds: {} });
  await assert.rejects(() => x.client.portfolio(), (e) => e.code === "NOT_CONFIGURED");
  assert.equal(site.contexts, 0);
  assert.equal(pinsErrText(Object.assign(new Error("m"), { code: "X" })), "[X] m");
});

// ── check / keep-alive / discover ────────────────────────────────────

test("check(): never logs in; reports logged-out and logged-in states", async () => {
  const site = makeSite();
  const x = mk(site);
  assert.deepEqual(await x.client.check(), { logged_in: false, reason: "no saved session" });
  await x.client.funds();
  const ok = await x.client.check();
  assert.equal(ok.logged_in, true); assert.equal(ok.account_selected, true);
  site.validCookies.clear();
  const before = site.logins;
  assert.equal((await x.client.check()).logged_in, false);
  assert.equal(site.logins, before);
});

test("keep-alive: skipped without recent PINS tool use; refreshes (and re-logs in, reserving 2 logins) after use", async () => {
  const site = makeSite();
  const x = mk(site);
  assert.equal((await x.client.keepAlive()).status, "skipped");
  await x.client.funds();
  assert.equal((await x.client.keepAlive()).status, "ok");
  assert.equal(site.logins, 1);
  site.validCookies.clear();
  assert.equal((await x.client.keepAlive()).status, "relogged_in");
  assert.equal(site.logins, 2);
  // keep-alive must leave 2 of the 6 logins for on-demand use
  for (let i = 0; i < 2; i++) { site.validCookies.clear(); assert.equal((await x.client.keepAlive()).status, "relogged_in"); }
  site.validCookies.clear();
  const r = await x.client.keepAlive();
  assert.equal(r.status, "failed"); assert.equal(r.code, "LOGIN_RATE_LIMIT");
  assert.equal(site.logins, 4);
  assert.equal((await x.client.funds()).source, "website"); // on-demand still has headroom
  assert.equal(site.logins, 5);
  site.clock.t += 25 * 3_600_000; // idle > 24h
  assert.equal((await x.client.keepAlive()).reason, "no PINS tool use in the last 24h");
});

test("discover login: writes reports, saves no state, does not count toward limits", async () => {
  const site = makeSite();
  const x = mk(site);
  const r = await x.client.login({ discover: true });
  assert.equal(r.discover, true); assert.equal(r.saved, false);
  assert.equal(r.reports.length, 3);
  assert.ok(!fs.existsSync(x.statePath));
  assert.equal(x.client.status().logins_last_24h, 0);
});

test("login(): ensures session + PINS selection, only logs in when needed", async () => {
  const site = makeSite();
  const x = mk(site);
  const a = await x.client.login();
  assert.deepEqual({ ...a, trading_account: undefined }, { logged_in: true, logged_in_now: true, account_selected: true, trading_account: undefined });
  const b = await x.client.login();
  assert.equal(b.logged_in_now, false);
  assert.equal(site.logins, 1);
});
