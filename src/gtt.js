// GTT (Good Till Triggered) orders for ICICI Breeze via signed REST.
// breezeconnect 1.0.31 has no GTT methods, so we sign requests ourselves using
// the exact scheme of the SDK's generateHeaders():
//   X-Checksum = "token " + sha256hex(timestamp + JSON.stringify(body) + secretKey)
// and read appKey / secretKey / apiSession (base64 "<user>:<key>") off the
// initialised SDK client. NEVER writes to stdout.

import https from "https";
import crypto from "crypto";

export const GTT_URL = "https://api.icicidirect.com/breezeapi/api/v1/gttorder";
const DAY_MS = 86_400_000;

// ── Signing ──────────────────────────────────────────────────────────

/** UTC ISO timestamp with ".000Z" (same format as the SDK). */
export function isoTimestamp(date = new Date()) {
  return date.toISOString().split(".")[0] + ".000Z";
}

/**
 * Build the compact body string, checksum and headers. The returned
 * `bodyString` is the exact string that was hashed and must be sent as-is.
 */
export function signRequest({ body, appKey, secretKey, sessionToken, now = () => new Date() }) {
  const timestamp = isoTimestamp(now());
  const bodyString = JSON.stringify(body);
  const checksum = crypto.createHash("sha256").update(timestamp + bodyString + secretKey).digest("hex");
  return {
    bodyString,
    headers: {
      "Content-Type": "application/json",
      "X-Checksum": "token " + checksum,
      "X-Timestamp": timestamp,
      "X-AppKey": appKey,
      "X-SessionToken": sessionToken,
    },
  };
}

/** Default transport: https.request with a body on any method (incl. GET/DELETE). */
export function httpsTransport({ method, url, headers, body, timeoutMs = 20000 }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method,
      headers: { ...headers, "Content-Length": Buffer.byteLength(body) },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf-8") }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("GTT request timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

const failure = (Status, Error) => ({ Success: null, Status, Error });

/**
 * Send a signed GTT request. Returns the parsed JSON on success
 * (`Status` 200 and `Error` null). Any failure is returned in the SDK shape
 * `{Success:null, Status, Error:"..."}` so isAuthError()/callBreeze() work.
 * Network failures throw.
 */
export async function gttRequest(client, method, body, { transport = httpsTransport, now, url = GTT_URL } = {}) {
  if (!["POST", "PUT", "GET", "DELETE"].includes(method)) throw new Error(`Unsupported GTT method ${method}`);
  const { appKey, secretKey, apiSession } = client || {};
  if (!appKey || !secretKey || !apiSession) throw new Error("Breeze client has no active session (appKey/secretKey/session token missing)");
  const { bodyString, headers } = signRequest({ body, appKey, secretKey, sessionToken: apiSession, now });
  const res = await transport({ method, url, headers, body: bodyString });
  let j;
  try { j = JSON.parse(res.text); } catch (_) { j = undefined; }
  if (j === undefined || j === null || typeof j !== "object") {
    return failure(res.status, `HTTP ${res.status}: ${String(res.text).slice(0, 300)}`);
  }
  const status = Number(j.Status ?? res.status);
  if (status !== 200 || (j.Error !== null && j.Error !== undefined && j.Error !== "")) {
    const e = j.Error ?? j.message ?? `HTTP ${res.status}`;
    return { ...j, Success: j.Success ?? null, Status: status, Error: typeof e === "string" ? e : JSON.stringify(e) };
  }
  return j;
}

/** True when a gttRequest result is a clean success. */
export function gttSucceeded(r) {
  return !!r && typeof r === "object" && Number(r.Status) === 200 && (r.Error === null || r.Error === undefined) && !!r.Success;
}

// ── Validation helpers ───────────────────────────────────────────────

const bad = (m) => { throw new Error(m); };
const need = (v, name) => { if (v === undefined || v === null || String(v).trim() === "") bad(`${name} is required`); return String(v).trim(); };

function oneOf(v, name, allowed) {
  const s = need(v, name);
  if (!allowed.includes(s)) bad(`${name} must be one of ${allowed.join(", ")} (got "${s}")`);
  return s;
}
function numStr(v, name, { positive = true } = {}) {
  const s = need(v, name);
  const n = Number(s);
  if (!Number.isFinite(n)) bad(`${name} must be numeric (got "${s}")`);
  if (positive ? n <= 0 : n < 0) bad(`${name} must be ${positive ? "> 0" : ">= 0"} (got "${s}")`);
  return s;
}
function intStr(v, name) {
  const s = need(v, name);
  if (!/^\d+$/.test(s) || Number(s) <= 0) bad(`${name} must be an integer > 0 (got "${s}")`);
  return s;
}
function isoDate(v, name) {
  const s = need(v, name);
  if (!/^\d{4}-\d{2}-\d{2}/.test(s) || Number.isNaN(Date.parse(s))) bad(`${name} must be an ISO 8601 date (got "${s}")`);
  return s;
}

const EXCHANGE = ["NFO"];
const PRODUCTS = ["futures", "options"];
const RIGHTS = ["call", "put", "others"];
const ACTIONS = ["buy", "sell"];
const LEG_TYPES = ["target", "stoploss"];

function legs(order_details, { three }) {
  if (!Array.isArray(order_details) || order_details.length === 0) bad("order_details must be a non-empty array");
  const out = order_details.map((l, i) => {
    if (!l || typeof l !== "object") bad(`order_details[${i}] must be an object`);
    const leg = {};
    if (three || l.gtt_leg_type !== undefined) leg.gtt_leg_type = oneOf(l.gtt_leg_type, `order_details[${i}].gtt_leg_type`, LEG_TYPES);
    leg.action = oneOf(l.action, `order_details[${i}].action`, ACTIONS);
    leg.limit_price = numStr(l.limit_price, `order_details[${i}].limit_price`);
    leg.trigger_price = numStr(l.trigger_price, `order_details[${i}].trigger_price`);
    return leg;
  });
  if (three) {
    const t = out.filter((l) => l.gtt_leg_type === "target").length;
    const s = out.filter((l) => l.gtt_leg_type === "stoploss").length;
    if (out.length !== 2 || t !== 1 || s !== 1) bad("three-leg GTT needs exactly one target leg and one stoploss leg in order_details");
  } else if (out.length !== 1) bad("single-leg GTT needs exactly one item in order_details");
  return out;
}

function instrument(a) {
  return {
    exchange_code: oneOf(a.exchange_code, "exchange_code", EXCHANGE),
    stock_code: need(a.stock_code, "stock_code"),
    product: oneOf(a.product, "product", PRODUCTS),
    quantity: intStr(a.quantity, "quantity"),
    expiry_date: isoDate(a.expiry_date, "expiry_date"),
    right: oneOf(a.right, "right", RIGHTS),
    strike_price: numStr(a.strike_price ?? "0", "strike_price", { positive: false }),
  };
}

// ── Body builders (key order is part of the signed string) ───────────

export function buildThreeLegPlace(a = {}) {
  const inst = instrument(a);
  const fresh_order_type = a.fresh_order_type === undefined ? "limit" : oneOf(a.fresh_order_type, "fresh_order_type", ["limit"]);
  return {
    ...inst,
    gtt_type: "cover_oco",
    fresh_order_action: oneOf(a.fresh_order_action, "fresh_order_action", ACTIONS),
    fresh_order_price: numStr(a.fresh_order_price, "fresh_order_price"),
    fresh_order_type,
    index_or_stock: oneOf(a.index_or_stock, "index_or_stock", ["index", "stock"]),
    trade_date: isoDate(a.trade_date, "trade_date"),
    order_details: legs(a.order_details, { three: true }),
  };
}

export function buildSingleLegPlace(a = {}) {
  const inst = instrument(a);
  return {
    ...inst,
    gtt_type: "single",
    index_or_stock: oneOf(a.index_or_stock, "index_or_stock", ["index", "stock"]),
    trade_date: isoDate(a.trade_date, "trade_date"),
    order_details: legs(a.order_details, { three: false }),
  };
}

export function buildModify(a = {}) {
  const gtt_type = oneOf(a.gtt_type, "gtt_type", ["cover_oco", "oco", "single"]);
  return {
    exchange_code: oneOf(a.exchange_code, "exchange_code", EXCHANGE),
    gtt_order_id: need(a.gtt_order_id, "gtt_order_id"),
    gtt_type,
    order_details: legs(a.order_details, { three: gtt_type !== "single" }),
  };
}

export function buildCancel(a = {}) {
  return {
    exchange_code: oneOf(a.exchange_code, "exchange_code", EXCHANGE),
    gtt_order_id: need(a.gtt_order_id, "gtt_order_id"),
  };
}

export function buildOrderBook(a = {}) {
  const from_date = isoDate(a.from_date, "from_date");
  const to_date = isoDate(a.to_date, "to_date");
  const span = Date.parse(to_date) - Date.parse(from_date);
  if (span < 0) bad("to_date must not be before from_date");
  if (span > 10 * DAY_MS) bad("date range must be at most 10 days");
  return { exchange_code: oneOf(a.exchange_code, "exchange_code", EXCHANGE), from_date, to_date };
}

/** Default order-book window: [today-9d 00:00:00Z, today 23:59:59Z]. */
export function defaultBookRange(now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  const from = new Date(Date.parse(day + "T00:00:00.000Z") - 9 * DAY_MS).toISOString().slice(0, 10);
  return { from_date: `${from}T00:00:00.000Z`, to_date: `${day}T23:59:59.000Z` };
}
