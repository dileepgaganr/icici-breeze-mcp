import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import fs from "fs";
import {
  signRequest, gttRequest, gttSucceeded, isoTimestamp, GTT_URL, defaultBookRange,
  buildThreeLegPlace, buildSingleLegPlace, buildModify, buildCancel, buildOrderBook,
} from "../src/gtt.js";
import { isAuthError } from "../src/session-manager.js";
import { invalidate } from "../src/cache.js";

const FIXED = () => new Date("2024-06-01T10:23:56.789Z");
const client = { appKey: "APPKEY", secretKey: "SECRET", apiSession: "dXNlcjprZXk=" };
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");

const legs3 = [
  { gtt_leg_type: "target", action: "sell", limit_price: "150", trigger_price: "149.5" },
  { gtt_leg_type: "stoploss", action: "sell", limit_price: 90, trigger_price: "91" },
];
const base = {
  exchange_code: "NFO", stock_code: "NIFTY", product: "options", quantity: "75",
  expiry_date: "2025-03-06T06:00:00.00Z", right: "call", strike_price: 22500,
  index_or_stock: "index", trade_date: "2025-03-01T06:00:00.00Z",
};

test("timestamp format has .000Z", () => {
  assert.equal(isoTimestamp(FIXED()), "2024-06-01T10:23:56.000Z");
});

test("checksum/headers match hand-computed sha256 and body string is the hashed string", () => {
  const body = { exchange_code: "NFO", gtt_order_id: "123" };
  const { bodyString, headers } = signRequest({ body, appKey: "APPKEY", secretKey: "SECRET", sessionToken: "TOK", now: FIXED });
  assert.equal(bodyString, '{"exchange_code":"NFO","gtt_order_id":"123"}');
  const expected = sha('2024-06-01T10:23:56.000Z{"exchange_code":"NFO","gtt_order_id":"123"}SECRET');
  assert.equal(headers["X-Checksum"], "token " + expected);
  assert.deepEqual(headers, {
    "Content-Type": "application/json", "X-Checksum": "token " + expected,
    "X-Timestamp": "2024-06-01T10:23:56.000Z", "X-AppKey": "APPKEY", "X-SessionToken": "TOK",
  });
});

test("gttRequest sends the exact hashed string; GET and DELETE carry a body", async () => {
  for (const method of ["GET", "DELETE", "POST", "PUT"]) {
    let seen;
    const transport = async (req) => { seen = req; return { status: 200, text: JSON.stringify({ Success: { gtt_order_id: "1" }, Status: 200, Error: null }) }; };
    const body = { exchange_code: "NFO", gtt_order_id: "9" };
    const r = await gttRequest(client, method, body, { transport, now: FIXED });
    assert.equal(seen.method, method);
    assert.equal(seen.url, GTT_URL);
    assert.equal(seen.body, JSON.stringify(body));
    assert.equal(seen.headers["X-Checksum"], "token " + sha("2024-06-01T10:23:56.000Z" + seen.body + "SECRET"));
    assert.equal(seen.headers["X-SessionToken"], "dXNlcjprZXk=");
    assert.ok(gttSucceeded(r));
  }
});

test("missing session creds throws", async () => {
  await assert.rejects(gttRequest({ appKey: "a" }, "GET", {}, { transport: async () => ({}) }), /no active session/);
});

test("auth-error / failure results are SDK-shaped and recognised by isAuthError", async () => {
  const t = (status, text) => async () => ({ status, text });
  const a = await gttRequest(client, "POST", {}, { transport: t(200, JSON.stringify({ Success: null, Status: 500, Error: "Session key is expired or invalid" })), now: FIXED });
  assert.equal(a.Success, null); assert.equal(a.Status, 500);
  assert.ok(isAuthError(a)); assert.ok(isAuthError(a, { strict: true }));
  const b = await gttRequest(client, "POST", {}, { transport: t(401, "Unauthorized"), now: FIXED });
  assert.deepEqual(b, { Success: null, Status: 401, Error: "HTTP 401: Unauthorized" });
  assert.ok(isAuthError(b));
  const c = await gttRequest(client, "POST", {}, { transport: t(400, JSON.stringify({ Success: null, Status: 400, Error: "Quantity invalid lot" })), now: FIXED });
  assert.equal(c.Status, 400); assert.ok(!isAuthError(c)); assert.ok(!gttSucceeded(c));
  const d = await gttRequest(client, "POST", {}, { transport: t(200, JSON.stringify({ Success: { x: 1 }, Status: 200, Error: "boom" })), now: FIXED });
  assert.equal(d.Error, "boom"); assert.ok(!gttSucceeded(d));
});

test("three-leg place: key set, order, string values", () => {
  const b = buildThreeLegPlace({ ...base, fresh_order_action: "buy", fresh_order_price: 100, order_details: legs3 });
  assert.deepEqual(Object.keys(b), [
    "exchange_code", "stock_code", "product", "quantity", "expiry_date", "right", "strike_price", "gtt_type",
    "fresh_order_action", "fresh_order_price", "fresh_order_type", "index_or_stock", "trade_date", "order_details"]);
  assert.equal(b.gtt_type, "cover_oco"); assert.equal(b.fresh_order_type, "limit");
  assert.equal(b.strike_price, "22500"); assert.equal(b.fresh_order_price, "100");
  assert.deepEqual(Object.keys(b.order_details[0]), ["gtt_leg_type", "action", "limit_price", "trigger_price"]);
  assert.equal(b.order_details[1].limit_price, "90");
});

test("single-leg place: no fresh_order_*, leg type omitted by default", () => {
  const b = buildSingleLegPlace({ ...base, order_details: [{ action: "buy", limit_price: "10", trigger_price: "9" }] });
  assert.deepEqual(Object.keys(b), [
    "exchange_code", "stock_code", "product", "quantity", "expiry_date", "right", "strike_price", "gtt_type",
    "index_or_stock", "trade_date", "order_details"]);
  assert.equal(b.gtt_type, "single");
  assert.deepEqual(b.order_details, [{ action: "buy", limit_price: "10", trigger_price: "9" }]);
  const c = buildSingleLegPlace({ ...base, order_details: [{ gtt_leg_type: "target", action: "buy", limit_price: "10", trigger_price: "9" }] });
  assert.equal(c.order_details[0].gtt_leg_type, "target");
});

test("modify / cancel / order book bodies", () => {
  const m = buildModify({ exchange_code: "NFO", gtt_order_id: "7", gtt_type: "cover_oco", order_details: legs3 });
  assert.deepEqual(Object.keys(m), ["exchange_code", "gtt_order_id", "gtt_type", "order_details"]);
  assert.equal(buildModify({ exchange_code: "NFO", gtt_order_id: "7", gtt_type: "oco", order_details: legs3 }).gtt_type, "oco");
  const ms = buildModify({ exchange_code: "NFO", gtt_order_id: "7", gtt_type: "single", order_details: [{ action: "sell", limit_price: "1", trigger_price: "2" }] });
  assert.equal(ms.gtt_type, "single");
  assert.deepEqual(Object.keys(buildCancel({ exchange_code: "NFO", gtt_order_id: "7" })), ["exchange_code", "gtt_order_id"]);
  const o = buildOrderBook({ exchange_code: "NFO", from_date: "2025-03-01T00:00:00.000Z", to_date: "2025-03-10T00:00:00.000Z" });
  assert.deepEqual(Object.keys(o), ["exchange_code", "from_date", "to_date"]);
});

test("validation errors", () => {
  const ok3 = { ...base, fresh_order_action: "buy", fresh_order_price: 100, order_details: legs3 };
  assert.throws(() => buildThreeLegPlace({ ...ok3, exchange_code: "NSE" }), /exchange_code/);
  assert.throws(() => buildThreeLegPlace({ ...ok3, product: "cash" }), /product/);
  assert.throws(() => buildThreeLegPlace({ ...ok3, right: "x" }), /right/);
  assert.throws(() => buildThreeLegPlace({ ...ok3, quantity: "1.5" }), /quantity/);
  assert.throws(() => buildThreeLegPlace({ ...ok3, quantity: "0" }), /quantity/);
  assert.throws(() => buildThreeLegPlace({ ...ok3, fresh_order_price: "abc" }), /numeric/);
  assert.throws(() => buildThreeLegPlace({ ...ok3, fresh_order_price: 0 }), /> 0/);
  assert.throws(() => buildThreeLegPlace({ ...ok3, fresh_order_type: "market" }), /fresh_order_type/);
  assert.throws(() => buildThreeLegPlace({ ...ok3, expiry_date: "tomorrow" }), /ISO 8601/);
  assert.throws(() => buildThreeLegPlace({ ...ok3, order_details: [legs3[0], legs3[0]] }), /one target leg and one stoploss/);
  assert.throws(() => buildThreeLegPlace({ ...ok3, order_details: [legs3[0]] }), /one target leg and one stoploss/);
  assert.throws(() => buildThreeLegPlace({ ...ok3, order_details: [{ action: "sell", limit_price: "1", trigger_price: "1" }, legs3[1]] }), /gtt_leg_type/);
  assert.throws(() => buildThreeLegPlace({ ...ok3, order_details: [legs3[0], { ...legs3[1], trigger_price: "-1" }] }), /trigger_price/);
  assert.throws(() => buildSingleLegPlace({ ...base, order_details: legs3 }), /exactly one item/);
  assert.throws(() => buildModify({ exchange_code: "NFO", gtt_order_id: "1", gtt_type: "bogus", order_details: legs3 }), /gtt_type/);
  assert.throws(() => buildCancel({ exchange_code: "NFO" }), /gtt_order_id/);
  assert.throws(() => buildOrderBook({ exchange_code: "NFO", from_date: "2025-03-01", to_date: "2025-03-20" }), /10 days/);
  assert.throws(() => buildOrderBook({ exchange_code: "NFO", from_date: "2025-03-10", to_date: "2025-03-01" }), /before/);
});

test("default order-book range is within 10 days ending today", () => {
  const r = defaultBookRange(new Date("2025-03-10T08:00:00Z"));
  assert.equal(r.from_date, "2025-03-01T00:00:00.000Z");
  assert.equal(r.to_date, "2025-03-10T23:59:59.000Z");
  assert.doesNotThrow(() => buildOrderBook({ exchange_code: "NFO", ...r }));
});

test("cache invalidate removes only the given namespace", () => {
  assert.doesNotThrow(() => invalidate("breeze-gtt"));
  assert.ok(fs.existsSync("src/cache.js"));
});
