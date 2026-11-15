import test from "node:test";
import assert from "node:assert/strict";
import { setup, mockBreezeClass } from "./helpers.js";
import {
  createRuntime, runAccounts, runWrite, resolveWriteAccount, echoAccount, summarizeOverview,
  accountReadSchema, accountOneSchema,
} from "../src/accounts-runtime.js";
import { isAuthError } from "../src/session-manager.js";

function rt({ delayMs = 0, ...o } = {}) {
  const { MockBreeze, instances } = mockBreezeClass({ delayMs });
  const w = setup(o);
  const state = { active: "default", cacheCalls: [] };
  const runtime = createRuntime({
    accounts: w.accounts, sessionMgr: w.mgr, BreezeConnect: MockBreeze, getActiveId: () => state.active, log: () => {},
    cachedFn: async (prefix, args, ttl, fn, sc) => { state.cacheCalls.push({ prefix, args }); return fn(); },
  });
  w.changed.length = 0;
  return { ...w, runtime, instances, state };
}

test("concurrent clients: both stay initialised; switching and token change reset only their own client", async () => {
  const x = rt({ checkToken: async () => "valid" });
  await x.runtime.callBreeze((b) => b.getFunds(), { account: "default" });
  await x.runtime.callBreeze((b) => b.getFunds(), { account: "pins" });
  assert.equal(x.instances.length, 2);
  assert.deepEqual([x.runtime.isActive("default"), x.runtime.isActive("pins")], [true, true]);
  x.state.active = "pins"; // "switch" the active account: nothing is torn down
  x.state.active = "default";
  assert.deepEqual([x.runtime.isActive("default"), x.runtime.isActive("pins")], [true, true]);
  await x.runtime.callBreeze((b) => b.getFunds());          // active default: reuses its client
  assert.equal(x.instances.length, 2);
  x.runtime.resetClient("pins");                            // token change for pins only
  assert.deepEqual([x.runtime.isActive("default"), x.runtime.isActive("pins")], [true, false]);
  await x.runtime.callBreeze((b) => b.getFunds(), { account: "pins" });
  assert.equal(x.instances.length, 3);
  assert.equal(x.instances[2].token, "old-pins");
  assert.equal(x.instances[0].token, "old-default");
});

test("concurrent first use of one account shares a single init", async () => {
  const x = rt({ delayMs: 20 });
  await Promise.all([1, 2, 3].map(() => x.runtime.ensureBreezeClient("default")));
  assert.equal(x.instances.length, 1);
});

test("auth error relogs the account actually used (not the active one); explicit account in cache keys", async () => {
  const logins = [];
  const x = rt({ autoLogin: async (o) => { logins.push(o.account); return `new-${o.account}`; }, checkToken: async ({ token }) => (token.startsWith("new-") ? "valid" : "invalid") });
  x.state.active = "default";
  let n = 0;
  const r = await x.runtime.callBreeze(async () => (++n === 1 ? { Success: null, Status: 500, Error: "Resource not available." } : { Success: [1] }), { account: "pins" }).catch((e) => e);
  assert.deepEqual(logins, ["pins"]);
  assert.deepEqual(r, { Success: [1] });
  await x.runtime.cachedBreeze(["funds", "pins"], 1000, async () => ({ Success: [] }), { account: "pins" });
  assert.deepEqual(x.state.cacheCalls.at(-1).args, ["funds", "pins"]);
});

test("runAccounts: both runs in parallel, one failing does not fail the other", async () => {
  const started = [];
  const out = await runAccounts("both", "default", async (id) => {
    started.push(id);
    await new Promise((r) => setTimeout(r, 20));
    if (id === "pins") throw new Error("pins session expired");
    return { Success: [1], id };
  });
  assert.deepEqual(started.sort(), ["default", "pins"]);
  assert.deepEqual(out.default, { Success: [1], id: "default" });
  assert.deepEqual(out.pins, { error: "pins session expired" });
  // single account returns the raw value; default = active
  assert.deepEqual(await runAccounts(undefined, "pins", async (id) => ({ id })), { id: "pins" });
  // unavailable (exclusive) accounts are reported, not attempted
  let called = [];
  const o2 = await runAccounts("both", "default", async (id) => { called.push(id); return 1; }, { unavailable: (id) => (id === "pins" ? "exclusive" : null) });
  assert.deepEqual(called, ["default"]);
  assert.deepEqual(o2.pins, { error: "exclusive", unavailable: true });
});

test("write tools echo account+label and reject 'both'", async () => {
  const accounts = { default: { label: "Non-PINS" }, pins: { label: "PINS" } };
  const ok = await runWrite("pins", "default", accounts, async (id) => ({ Success: { order_id: id }, Status: 200 }));
  assert.equal(ok.ok, true);
  assert.equal(ok.data.account, "pins"); assert.equal(ok.data.label, "PINS");
  assert.equal(ok.data.Success.order_id, "pins");
  const dflt = await runWrite(undefined, "default", accounts, async () => ({ Success: 1 }));
  assert.equal(dflt.data.account, "default");
  const both = await runWrite("both", "default", accounts, async () => { throw new Error("should not run"); });
  assert.equal(both.ok, false); assert.match(both.message, /not 'both'/);
  const failed = await runWrite("pins", "default", accounts, async () => { throw new Error("boom"); });
  assert.match(failed.message, /^\[account=pins \(PINS\)\] boom/);
  assert.throws(() => resolveWriteAccount("both", "default"));
  assert.deepEqual(echoAccount([1], "pins", "PINS"), { account: "pins", label: "PINS", result: [1] });
  // schemas: write/market-data accept only default|pins, reads accept both
  assert.equal(accountOneSchema.safeParse("both").success, false);
  assert.equal(accountOneSchema.safeParse("pins").success, true);
  assert.equal(accountOneSchema.safeParse(undefined).success, true);
  assert.equal(accountReadSchema.safeParse("both").success, true);
});

test("same fingerprint blocks PINS writes (not default writes or PINS reads)", async () => {
  const x = rt({ checkToken: async () => "valid", fetchIdentity: async () => ({ idirect_userid: "U", idirect_lastlogin_time: String(Math.random()) }) });
  await x.mgr.refreshIdentity("default"); await x.mgr.refreshIdentity("pins");
  assert.equal(x.mgr.sameAccountDetected(), true);
  await assert.rejects(x.runtime.callBreeze((b) => b.placeOrder({}), { write: true, account: "pins" }), /Refusing PINS write/);
  assert.equal(x.instances.length, 0); // refused before touching a client
  const d = await x.runtime.callBreeze((b) => b.placeOrder({}), { write: true, account: "default" });
  assert.equal(d.Status, 200);
  const r = await x.runtime.callBreeze((b) => b.getFunds(), { account: "pins" });
  assert.equal(r.Status, 200);
  x.settings.allowIdenticalAccounts = true; // explicit override
  assert.equal((await x.runtime.callBreeze((b) => b.placeOrder({}), { write: true, account: "pins" })).Status, 200);
});

test("distinct fingerprints allow PINS writes", async () => {
  const x = rt({ checkToken: async () => "valid", fetchIdentity: async ({ token }) => ({ idirect_userid: token }) });
  await x.mgr.refreshIdentity("default"); await x.mgr.refreshIdentity("pins");
  assert.equal(x.mgr.sameAccountDetected(), false);
  assert.equal((await x.runtime.callBreeze((b) => b.placeOrder({}), { write: true, account: "pins" })).Status, 200);
});

test("warmUp only initialises clients whose token is valid", async () => {
  const x = rt({ checkToken: async ({ token }) => (token === "old-default" ? "valid" : "invalid") });
  const started = await x.runtime.warmUp();
  assert.deepEqual(started, ["default"]);
  assert.equal(x.instances.length, 1);
});

test("isAuthError: 'Resource not available.' is loose-only (read relogin yes, write no)", () => {
  const res = { Success: null, Status: 500, Error: "Resource not available." };
  assert.equal(isAuthError(res), true);
  assert.equal(isAuthError(res, { strict: true }), false);
  assert.equal(isAuthError("getFunds() Error: Resource not available."), true);
  assert.equal(isAuthError("Resource not available.", { strict: true }), false);
});

test("summarizeOverview: counts always; totals only when fields are present on every row", () => {
  const s = summarizeOverview({
    portfolioHoldings: { Success: [{ quantity: "10", average_price: "100", current_market_price: "110" }, { quantity: 5, average_price: 20, current_market_price: 30 }] },
    demat: { Success: [{}, {}, {}] }, positions: { Success: [{}] },
  });
  assert.equal(s.portfolio_holdings_count, 2); assert.equal(s.demat_holdings_count, 3); assert.equal(s.positions_count, 1);
  assert.equal(s.invested_value, 1100); assert.equal(s.market_value, 1250);
  const u = summarizeOverview({ portfolioHoldings: { Success: [{ quantity: 1 }] }, demat: { error: "x" }, positions: null });
  assert.equal(u.invested_value, null); assert.equal(u.market_value, null); assert.equal(u.demat_holdings_count, null);
});
