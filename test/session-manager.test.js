import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import {
  createSettings, applyEnv, createSessionManager, isAuthError, callWithRelogin, envKeyFor, writeEnvToken,
} from "../src/session-manager.js";
import { LoginCredentialError } from "../src/auto-login.js";

const ENV = {
  BREEZE_API_KEY: "key", BREEZE_API_SECRET: "sec",
  BREEZE_USER_ID: "u1", BREEZE_PASSWORD: "p1", BREEZE_TOTP_SECRET: "GEZDGNBVGY3TQOJQ",
  BREEZE_ACCOUNT_MATCH_PINS: "PINS",
};

function setup({ env = ENV, autoLogin, checkToken, now, fetchIdentity, opts = {}, dir: sharedDir, settingsPatch } = {}) {
  const dir = sharedDir || fs.mkdtempSync(path.join(os.tmpdir(), "sm-"));
  const envPath = path.join(dir, ".env");
  if (!sharedDir || !fs.existsSync(envPath)) fs.writeFileSync(envPath, "BREEZE_SESSION_TOKEN=old-default\nBREEZE_SESSION_TOKEN_PINS=old-pins\nOTHER=keep\n");
  const accounts = {}; const settings = createSettings();
  applyEnv(accounts, settings, { ...env, BREEZE_SESSION_TOKEN: "old-default", BREEZE_SESSION_TOKEN_PINS: "old-pins" });
  Object.assign(settings, settingsPatch || {});
  const t = { v: 1_000_000 };
  const changed = [];
  const mgr = createSessionManager({
    accounts, settings, envPath, statePath: path.join(dir, "state.json"),
    autoLogin: autoLogin || (async () => "new-token"),
    checkToken: checkToken || (async () => "invalid"),
    fetchIdentity: fetchIdentity || (async () => null), // never touch the network in tests
    now: now || (() => t.v), log: () => {}, onTokenChanged: (id) => changed.push(id),
    lockPollMs: 10, ...opts,
  });
  return { dir, envPath, accounts, settings, mgr, t, changed };
}
const readEnv = (p) => fs.readFileSync(p, "utf-8");

test("applyEnv: PINS creds fall back to default, overrides respected", () => {
  const accounts = {}; const s = createSettings();
  applyEnv(accounts, s, { ...ENV, BREEZE_USER_ID_PINS: "pu", BREEZE_ACCOUNT_MATCH_PINS: "PINS", BREEZE_KEEPALIVE_MINUTES: "10", BREEZE_AUTOLOGIN_HEADLESS: "false", BREEZE_AUTO_LOGIN: "true" });
  assert.equal(accounts.pins.creds.userId, "pu");
  assert.equal(accounts.pins.creds.password, "p1");
  assert.equal(accounts.default.creds.userId, "u1");
  assert.equal(accounts.pins.creds.accountMatch, "PINS");
  assert.equal(s.keepAliveMinutes, 10);
  assert.equal(s.headless, false);
  applyEnv(accounts, s, { ...ENV, BREEZE_AUTO_LOGIN: "false" });
  assert.equal(s.autoLoginFlag, false);
});

test("writes token to the correct env key per account", async () => {
  const { mgr, envPath, accounts } = setup();
  await mgr.refreshAccount("pins", { force: true });
  let env = readEnv(envPath);
  assert.match(env, /^BREEZE_SESSION_TOKEN_PINS=new-token$/m);
  assert.match(env, /^BREEZE_SESSION_TOKEN=old-default$/m);
  assert.match(env, /^OTHER=keep$/m);
  assert.equal(accounts.pins.sessionToken, "new-token");
  assert.equal(accounts.default.sessionToken, "old-default");
  await mgr.refreshAccount("default", { force: true });
  env = readEnv(envPath);
  assert.match(env, /^BREEZE_SESSION_TOKEN=new-token$/m);
  assert.equal(envKeyFor("pins"), "BREEZE_SESSION_TOKEN_PINS");
});

test("writeEnvToken handles '$' in token and missing key", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sm-"));
  const p = path.join(dir, ".env");
  fs.writeFileSync(p, "A=1");
  await writeEnvToken(p, "BREEZE_SESSION_TOKEN", "a$&b");
  await writeEnvToken(p, "BREEZE_SESSION_TOKEN", "x$1y");
  assert.equal(readEnv(p), "A=1\nBREEZE_SESSION_TOKEN=x$1y\n");
});

test("single-flight: concurrent refreshes share one login", async () => {
  let calls = 0;
  const { mgr } = setup({ autoLogin: async () => { calls++; await new Promise((r) => setTimeout(r, 30)); return "tok"; } });
  const rs = await Promise.all([1, 2, 3].map(() => mgr.refreshAccount("default", { force: true })));
  assert.equal(calls, 1);
  assert.ok(rs.every((r) => r.ok));
});

test("valid session => no login; unknown => no login; invalid => login", async () => {
  let logins = 0; let result = "valid";
  const { mgr } = setup({ autoLogin: async () => { logins++; return "t"; }, checkToken: async () => result });
  assert.equal((await mgr.refreshAccount("default")).status, "valid");
  result = "unknown";
  assert.equal((await mgr.refreshAccount("default")).status, "unknown");
  assert.equal(logins, 0);
  result = "invalid";
  assert.equal((await mgr.refreshAccount("default")).status, "refreshed");
  assert.equal(logins, 1);
});

test("ifTokenIs skips relogin when someone already refreshed", async () => {
  let logins = 0;
  const { mgr } = setup({ autoLogin: async () => { logins++; return "t"; } });
  const r = await mgr.refreshAccount("default", { force: true, ifTokenIs: "some-older-token" });
  assert.equal(r.status, "already_refreshed");
  assert.equal(logins, 0);
});

test("backoff: >=15min after failure, exponential, capped at 2h, resets on success", async () => {
  let fail = true; let logins = 0;
  const { mgr, t } = setup({ opts: { maxLoginsPer24h: 100 }, autoLogin: async () => { logins++; if (fail) throw new Error("boom"); return "ok-token"; } });
  let r = await mgr.refreshAccount("default", { force: true });
  assert.equal(r.status, "failed");
  assert.equal(mgr.state("default").nextAllowedAttemptAt - t.v, 15 * 60_000);
  t.v += 14 * 60_000;
  r = await mgr.refreshAccount("default", { force: true });
  assert.equal(r.status, "backoff");
  assert.equal(logins, 1);
  t.v += 2 * 60_000;
  await mgr.refreshAccount("default", { force: true });
  assert.equal(mgr.state("default").nextAllowedAttemptAt - t.v, 30 * 60_000);
  for (let i = 0; i < 6; i++) { t.v = mgr.state("default").nextAllowedAttemptAt + 1; await mgr.refreshAccount("default", { force: true }); }
  assert.equal(mgr.state("default").nextAllowedAttemptAt - t.v, 2 * 60 * 60_000);
  fail = false;
  t.v = mgr.state("default").nextAllowedAttemptAt + 1;
  r = await mgr.refreshAccount("default", { force: true });
  assert.equal(r.status, "refreshed");
  assert.equal(mgr.state("default").failures, 0);
  assert.equal(mgr.state("default").nextAllowedAttemptAt, null);
});

test("LoginCredentialError disables auto-login until credentials change", async () => {
  let logins = 0;
  const { mgr, accounts, t } = setup({ autoLogin: async () => { logins++; throw new LoginCredentialError("Invalid password"); } });
  const r = await mgr.refreshAccount("default", { force: true });
  assert.equal(r.status, "disabled");
  assert.equal(mgr.canAutoLogin("default"), false);
  t.v += 10 * 60 * 60_000; // time passing does not help
  assert.equal((await mgr.refreshAccount("default", { force: true })).status, "disabled");
  assert.equal(logins, 1);
  assert.match(mgr.describe("default").auto_login_disabled_reason, /credentials rejected/);
  accounts.default.creds.password = "fixed"; // .env edited
  assert.equal(mgr.canAutoLogin("default"), true);
  assert.equal((await mgr.refreshAccount("default", { force: true })).status, "disabled"); // attempted again with new creds, rejected again
  assert.equal(logins, 2);
});

test("not configured without creds", async () => {
  const { mgr } = setup({ env: { BREEZE_API_KEY: "k", BREEZE_API_SECRET: "s" } });
  assert.equal(mgr.isConfigured("default"), false);
  assert.equal((await mgr.refreshAccount("default", { force: true })).status, "not_configured");
});

test("keepAliveOnce relogs only invalid accounts that can auto-login", async () => {
  const logins = [];
  const states = { default: "valid", pins: "invalid" };
  const { mgr, accounts } = setup({
    autoLogin: async (o) => { logins.push(o.account); return "t"; },
    checkToken: async ({ token }) => (token === "old-default" ? states.default : states.pins),
  });
  await mgr.keepAliveOnce();
  assert.deepEqual(logins, ["pins"]);
  assert.equal(accounts.pins.sessionToken, "t");
});

test("PINS auto-login allowed when sharing login+key; identical identity => token not persisted, flagged, backed off", async () => {
  const { BREEZE_ACCOUNT_MATCH_PINS, ...shared } = ENV;
  const logins = [];
  const same = { idirect_userid: "U1", idirect_user_name: "N", idirect_lastlogin_time: "now", session_token: "x" };
  const { mgr, accounts, envPath, t } = setup({
    env: shared, fetchIdentity: async () => ({ ...same, idirect_lastlogin_time: String(Math.random()) }),
    autoLogin: async (o) => { logins.push(o.account); return `tok-${o.account}`; },
  });
  assert.equal(mgr.isConfigured("pins"), true);
  assert.equal((await mgr.refreshAccount("default", { force: true })).status, "refreshed");
  const r = await mgr.refreshAccount("pins", { force: true });
  assert.equal(r.ok, false);
  assert.equal(r.status, "same_account");
  assert.equal(accounts.pins.sessionToken, "old-pins");               // not replaced
  assert.doesNotMatch(readEnv(envPath), /tok-pins/);                  // not persisted
  assert.equal(mgr.sameAccountDetected(), true);
  assert.equal(mgr.describe("pins").same_account_detected, true);
  assert.equal(mgr.state("pins").failures, 1);
  assert.equal((await mgr.refreshAccount("pins", { force: true })).status, "disabled");                 // same account => auto-login off (retries would log default out)
  t.v += 16 * 60_000;
  accounts.pins.creds.accountMatch = "PINS"; // user fixed .env -> flag/backoff clear
  assert.equal(mgr.describe("pins").same_account_detected, false);
  // Own login id makes PINS distinguishable
  const { mgr: m2 } = setup({ env: { ...shared, BREEZE_USER_ID_PINS: "u2" } });
  assert.equal(m2.isConfigured("pins"), true);
});

test("distinct identities: PINS login is persisted", async () => {
  let n = 0;
  const { mgr, accounts } = setup({
    fetchIdentity: async ({ token }) => ({ idirect_userid: token }),
    autoLogin: async (o) => `tok-${o.account}`,
  });
  assert.equal((await mgr.refreshAccount("default", { force: true })).status, "refreshed");
  assert.equal((await mgr.refreshAccount("pins", { force: true })).status, "refreshed");
  assert.equal(accounts.pins.sessionToken, "tok-pins");
  assert.equal(mgr.sameAccountDetected(), false);
  void n;
});

test("isAuthError detection", () => {
  assert.ok(isAuthError({ Success: null, Status: 401, Error: "x" }));
  assert.ok(isAuthError({ Success: null, Status: 403, Error: null }));
  assert.ok(isAuthError({ Success: null, Status: 500, Error: "Invalid Session Token" }));
  assert.ok(isAuthError({ Success: "", Status: 500, Error: "API Session Error" }));
  assert.ok(isAuthError("getFunds() ErrorAxiosError: Request failed with status code 401\n    at foo"));
  assert.ok(isAuthError(new Error("Could not authenticate credentials. Please check token and keys")));
  assert.ok(!isAuthError({ Success: { a: 1 }, Status: 200, Error: null }));
  assert.ok(!isAuthError({ Success: { a: 1 }, Status: 200, Error: "session" }));
  assert.ok(!isAuthError({ Success: null, Status: 500, Error: "Insufficient margin" }));
  assert.ok(!isAuthError("boom\n    at x (session.js:1)"));
  const e = new Error("session failed"); e.noRelogin = true;
  assert.ok(!isAuthError(e));
  // strict mode (write tools): ambiguous words don't count
  assert.ok(!isAuthError({ Success: null, Status: 500, Error: "Please login to exchange" }, { strict: true }));
  assert.ok(isAuthError({ Success: null, Status: 401 }, { strict: true }));
  assert.ok(isAuthError({ Success: null, Status: 500, Error: "Invalid session token" }, { strict: true }));
});

test("callWithRelogin retries exactly once after auth error", async () => {
  let runs = 0, refreshes = 0;
  const res = await callWithRelogin({
    run: async () => (++runs === 1 ? { Success: null, Status: 401, Error: "expired" } : { Success: { ok: 1 } }),
    refresh: async () => { refreshes++; return { ok: true }; },
  });
  assert.deepEqual(res, { Success: { ok: 1 } });
  assert.equal(runs, 2); assert.equal(refreshes, 1);

  runs = 0; refreshes = 0;
  const res2 = await callWithRelogin({
    run: async () => { runs++; return { Success: null, Status: 401, Error: "still bad" }; },
    refresh: async () => { refreshes++; return { ok: true }; },
  });
  assert.equal(res2.Status, 401);
  assert.equal(runs, 2); assert.equal(refreshes, 1);
});

test("callWithRelogin: thrown auth error retried; non-auth errors not; failed refresh rethrows", async () => {
  let runs = 0;
  const r = await callWithRelogin({
    run: async () => { if (++runs === 1) throw "x() Error: Request failed with status code 401"; return "fine"; },
    refresh: async () => ({ ok: true }),
  });
  assert.equal(r, "fine");

  let refreshed = 0;
  await assert.rejects(callWithRelogin({
    run: async () => { throw new Error("network down"); },
    refresh: async () => { refreshed++; return { ok: true }; },
  }), /network down/);
  assert.equal(refreshed, 0);

  await assert.rejects(callWithRelogin({
    run: async () => { throw "Request failed with status code 401"; },
    refresh: async () => ({ ok: false }),
  }), /401/);
});

test("write tools: no retry on non-auth failures or ambiguous text", async () => {
  let refreshed = 0, runs = 0;
  const r = await callWithRelogin({
    write: true,
    run: async () => { runs++; return { Success: null, Status: 500, Error: "Please login again to exchange segment" }; },
    refresh: async () => { refreshed++; return { ok: true }; },
  });
  assert.equal(runs, 1); assert.equal(refreshed, 0); assert.equal(r.Status, 500);
  const ok = await callWithRelogin({
    write: true,
    run: async () => { runs++; return { Success: { order_id: "1" }, Status: 200 }; },
    refresh: async () => { refreshed++; return { ok: true }; },
  });
  assert.equal(ok.Success.order_id, "1"); assert.equal(refreshed, 0);
});
