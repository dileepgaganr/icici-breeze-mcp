import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { setup, exclusiveWorld } from "./helpers.js";
import { heartbeatFresh, writeHeartbeat, readHeartbeat, fingerprintIdentity } from "../src/session-manager.js";
import { LoginCredentialError, AutoLoginError } from "../src/auto-login.js";

const MIN = 60_000;

// Drive two logins that each invalidate the other account => exclusive mode.
async function reachExclusive(w, x) {
  assert.equal((await x.mgr.refreshAccount("default", { force: true })).status, "refreshed");
  assert.equal(x.mgr.modeInfo().session_mode, "unknown");
  assert.equal(x.mgr.modeInfo().exclusive_evidence.count_24h, 1);
  x.t.v += 3 * MIN;
  assert.equal((await x.mgr.refreshAccount("pins", { force: true })).status, "refreshed");
}

test("exclusivity: login that kills the other session x2 within 24h => exclusive mode (persisted)", async () => {
  const w = exclusiveWorld();
  const x = setup({ autoLogin: w.autoLogin, checkToken: w.checkToken });
  await reachExclusive(w, x);
  const m = x.mgr.modeInfo();
  assert.equal(m.session_mode, "exclusive");
  assert.equal(m.live_account, "pins");
  assert.match(m.session_mode_reason, /one active session per API key/);
  assert.equal(m.exclusive_evidence.count_24h, 2);
  // persisted: a fresh manager on the same state file sees it
  const y = setup({ dir: x.dir, autoLogin: w.autoLogin, checkToken: w.checkToken });
  assert.equal(y.mgr.modeInfo().session_mode, "exclusive");
  assert.equal(y.mgr.getLive(), "pins");
  // reset
  assert.equal(x.mgr.resetMode().session_mode, "unknown");
  assert.equal(x.mgr.modeInfo().exclusive_evidence.count_24h, 0);
});

test("concurrent sessions never trigger exclusive mode", async () => {
  const x = setup({ autoLogin: async (o) => `tok-${o.account}`, checkToken: async () => "valid" });
  await x.mgr.refreshAccount("default", { force: true });
  x.t.v += 3 * MIN;
  await x.mgr.refreshAccount("pins", { force: true });
  const m = x.mgr.modeInfo();
  assert.equal(m.session_mode, "unknown");
  assert.ok(m.concurrent_observations >= 1);
});

test("evidence older than 24h does not count", async () => {
  const w = exclusiveWorld();
  const x = setup({ autoLogin: w.autoLogin, checkToken: w.checkToken });
  await x.mgr.refreshAccount("default", { force: true });
  x.t.v += 25 * 60 * MIN;
  w.live = null; // tokens valid again
  x.mgr.state("pins"); await x.mgr.refreshAccount("pins", { force: true });
  assert.equal(x.mgr.modeInfo().session_mode, "unknown");
});

test("exclusive keep-alive only keeps the live account alive (no flip-flop)", async () => {
  const w = exclusiveWorld();
  const x = setup({ autoLogin: w.autoLogin, checkToken: w.checkToken });
  await reachExclusive(w, x);
  w.logins.length = 0;
  x.t.v += 3 * MIN;
  await x.mgr.keepAliveOnce();                 // live=pins valid, default invalid -> must NOT relogin default
  assert.deepEqual(w.logins, []);
  w.live = "gone";                             // live session dies
  x.t.v += 3 * MIN;
  await x.mgr.keepAliveOnce();
  assert.deepEqual(w.logins, ["pins"]);        // only the live account is re-logged-in
  assert.match(x.mgr.exclusiveUnavailable("default"), /only one active session per API key/);
  assert.equal(x.mgr.exclusiveUnavailable("pins"), null);
  assert.equal((await x.mgr.refreshAccount("default", { force: true })).status, "exclusive_blocked");
});

test("automatic switch: serialized, <=1 per 2 min, daily cap, clear errors", async () => {
  const w = exclusiveWorld();
  const x = setup({ autoLogin: w.autoLogin, checkToken: w.checkToken, opts: { maxSwitchesPerDay: 3, maxLoginsPer24hExclusive: 100, maxLoginsPer24h: 100 } });
  await reachExclusive(w, x);
  w.logins.length = 0;
  x.t.v += 3 * MIN;
  assert.equal((await x.mgr.switchTo("pins")).status, "not_needed");
  const s1 = await x.mgr.switchTo("default");
  assert.equal(s1.ok, true); assert.equal(s1.status, "switched");
  assert.equal(x.mgr.getLive(), "default");
  const tooSoon = await x.mgr.switchTo("pins");
  assert.equal(tooSoon.ok, false); assert.equal(tooSoon.status, "switch_limited"); assert.match(tooSoon.message, /one switch per 2 min/);
  x.t.v += 3 * MIN;
  assert.equal((await x.mgr.switchTo("pins")).status, "switched");
  x.t.v += 3 * MIN;
  assert.equal((await x.mgr.switchTo("default")).status, "switched");
  x.t.v += 3 * MIN;
  const capped = await x.mgr.switchTo("pins");
  assert.equal(capped.ok, false); assert.match(capped.message, /limit reached \(3 per 24h\)/);
  assert.deepEqual(w.logins, ["default", "pins", "default"]);
  // concurrent requests are single-flight/serialized: second sees the first's result
  x.t.v += 25 * 60 * MIN; // window rolls
  const [a, b] = await Promise.all([x.mgr.switchTo("pins"), x.mgr.switchTo("pins")]);
  assert.equal(a.status, "switched"); assert.equal(b.status, "not_needed");
});

test("rate guard: max 6 auto-logins per account per 24h, then backoff with clear message", async () => {
  const x = setup({ autoLogin: async () => "t", checkToken: async () => "invalid" });
  for (let i = 0; i < 6; i++) { assert.equal((await x.mgr.refreshAccount("default", { force: true })).status, "refreshed"); x.t.v += MIN; }
  const r = await x.mgr.refreshAccount("default", { force: true });
  assert.equal(r.ok, false); assert.equal(r.status, "backoff");
  assert.match(r.message, /rate guard: 6 auto-logins .*max 6/);
  assert.equal(x.mgr.describe("default").logins_last_24h, 6);
  // other account unaffected
  assert.equal((await x.mgr.refreshAccount("pins", { force: true })).status, "refreshed");
  x.t.v += 24 * 60 * MIN;
  assert.equal((await x.mgr.refreshAccount("default", { force: true })).status, "refreshed");
});

test("login lock: two managers sharing a dir => second adopts the first's token, no double login", async () => {
  let logins = 0;
  const check = async ({ token }) => (token === "shared-tok" ? "valid" : "invalid");
  const slow = async (o) => { logins++; await new Promise((r) => setTimeout(r, 60)); return "shared-tok"; };
  const a = setup({ autoLogin: slow, checkToken: check });
  const b = setup({ dir: a.dir, autoLogin: slow, checkToken: check });
  const [ra, rb] = await Promise.all([a.mgr.refreshAccount("default", { force: true }), b.mgr.refreshAccount("default", { force: true })]);
  assert.equal(logins, 1);
  assert.deepEqual([ra.status, rb.status].sort(), ["adopted", "refreshed"]);
  assert.equal(a.accounts.default.sessionToken, "shared-tok");
  assert.equal(b.accounts.default.sessionToken, "shared-tok");
  assert.equal(fs.existsSync(path.join(a.dir, "login.lock")), false); // released
});

test("login lock: stale lock (>3 min) is taken over; fresh lock blocks without logging in", async () => {
  let logins = 0;
  const x = setup({ autoLogin: async () => { logins++; return "t"; }, opts: { lockWaitMs: 80 } });
  const lock = path.join(x.dir, "login.lock");
  fs.writeFileSync(lock, JSON.stringify({ pid: 1, host: "h", at: x.t.v - 4 * MIN }));
  assert.equal((await x.mgr.refreshAccount("default", { force: true })).status, "refreshed");
  assert.equal(logins, 1);
  fs.writeFileSync(lock, JSON.stringify({ pid: 1, host: "h", at: x.t.v - 10_000 }));
  x.t.v += 0;
  const r = await x.mgr.refreshAccount("pins", { force: true });
  assert.equal(r.ok, false); assert.match(r.message, /login lock/);
  assert.equal(logins, 1);
  assert.equal(x.mgr.state("pins").failures, 0); // lock contention is not a login failure
  assert.equal(fs.existsSync(lock), true);       // someone else's lock is left alone
});

test("heartbeat freshness and passive keep-alive", async () => {
  const now = Date.parse("2026-01-01T10:00:00Z");
  assert.equal(heartbeatFresh({ at: "2026-01-01T09:30:00Z" }, now, 30), true);
  assert.equal(heartbeatFresh({ at: "2026-01-01T08:59:00Z" }, now, 30), false);  // > 2x30m
  assert.equal(heartbeatFresh({ at: null }, now, 30), false);
  assert.equal(heartbeatFresh(null, now, 30), false);
  let logins = 0;
  const x = setup({ autoLogin: async () => { logins++; return "t"; }, checkToken: async () => "invalid", now: () => Date.now() });
  assert.equal(x.mgr.refresherInfo().source, "self");
  writeHeartbeat(path.join(x.dir, "refresher-heartbeat.json"), { at: new Date().toISOString() });
  const info = x.mgr.refresherInfo();
  assert.equal(info.source, "container"); assert.ok(info.heartbeat_at);
  await x.mgr.keepAliveOnce({ passive: true });
  assert.equal(logins, 0);                       // passive: check/adopt only
  // passive still adopts a token written by the container
  fs.writeFileSync(x.envPath, "BREEZE_SESSION_TOKEN=container-tok\nBREEZE_SESSION_TOKEN_PINS=old-pins\n");
  await x.mgr.keepAliveOnce({ passive: true });
  assert.equal(x.accounts.default.sessionToken, "container-tok");
  assert.deepEqual(x.changed.filter((c) => c === "default").length >= 1, true);
  // stopped container (at:null) => host owns keep-alive again
  writeHeartbeat(path.join(x.dir, "refresher-heartbeat.json"), { at: null, status: "stopped" });
  assert.equal(x.mgr.refresherInfo().source, "self");
  assert.equal(readHeartbeat(path.join(x.dir, "refresher-heartbeat.json")).status, "stopped");
});

test("fingerprintIdentity ignores volatile fields and stores only a hash", () => {
  const a = fingerprintIdentity({ idirect_userid: "U", idirect_user_name: "N", session_token: "x", idirect_lastlogin_time: "1", exg_trade_date: { NSE: "d" }, exg_status: { NSE: "open" } });
  const b = fingerprintIdentity({ idirect_userid: "U", idirect_user_name: "N", session_token: "y", idirect_lastlogin_time: "2", exg_trade_date: { NSE: "e" }, exg_status: { NSE: "closed" } });
  const c = fingerprintIdentity({ idirect_userid: "V", idirect_user_name: "N" });
  assert.equal(a, b); assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.equal(fingerprintIdentity(null), null);
  assert.equal(fingerprintIdentity({ session_token: "x" }), null);
});

test("persisted state holds identity hashes only (no PII)", async () => {
  const x = setup({ autoLogin: async () => "t", fetchIdentity: async () => ({ idirect_userid: "SECRETUSER", idirect_user_name: "SECRET NAME" }) });
  await x.mgr.refreshAccount("default", { force: true });
  const raw = fs.readFileSync(path.join(x.dir, "state.json"), "utf-8");
  assert.doesNotMatch(raw, /SECRET/);
  assert.match(raw, /"identityFp": "[0-9a-f]{16}"/);
});

test("discover: never persists a token and does not count toward backoff/rate limits", async () => {
  const x = setup({
    autoLogin: async (o) => { assert.equal(o.discover, true); assert.equal(o.accountMatch, undefined); throw Object.assign(new AutoLoginError("saved", "DISCOVERED"), { discoverPath: "/x/discover-pins.json" }); },
  });
  const before = fs.readFileSync(x.envPath, "utf-8");
  const r = await x.mgr.discover("pins");
  assert.deepEqual([r.ok, r.status, r.file], [true, "discovered", "/x/discover-pins.json"]);
  assert.equal(fs.readFileSync(x.envPath, "utf-8"), before);
  assert.equal(x.accounts.pins.sessionToken, "old-pins");
  assert.equal(x.mgr.describe("pins").logins_last_24h, 0);
  assert.equal(x.mgr.state("pins").failures, 0);
  // token arriving in discover mode is not saved either
  const y = setup({ autoLogin: async () => "tok" });
  assert.equal((await y.mgr.discover("default")).status, "token_arrived");
  assert.equal(y.accounts.default.sessionToken, "old-default");
  // a credential rejection DOES count
  const z = setup({ autoLogin: async () => { throw new LoginCredentialError("Invalid password"); } });
  assert.equal((await z.mgr.discover("default")).status, "disabled");
  assert.ok(z.mgr.describe("default").auto_login_disabled_reason);
});

test("ACCOUNT_SELECTION_REQUIRED disables auto-login until config changes (no retry loop)", async () => {
  let logins = 0;
  const x = setup({ autoLogin: async () => { logins++; throw new AutoLoginError("selection", "ACCOUNT_SELECTION_REQUIRED"); } });
  assert.equal((await x.mgr.refreshAccount("default", { force: true })).status, "disabled");
  x.t.v += 3 * 60 * MIN;
  assert.equal((await x.mgr.refreshAccount("default", { force: true })).status, "disabled");
  assert.equal(logins, 1);
  x.accounts.default.creds.accountMatch = "NON-PINS"; // user set BREEZE_ACCOUNT_MATCH
  assert.equal(x.mgr.canAutoLogin("default"), true);
});
