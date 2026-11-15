import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BreezeConnect } from "breezeconnect";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import https from "https";
import http from "http";
import { fileURLToPath } from "url";
import express from "express";
import crypto from "crypto";
import { cached, invalidate } from "./cache.js";
import {
  gttRequest, gttSucceeded, buildThreeLegPlace, buildSingleLegPlace, buildModify, buildCancel, buildOrderBook, defaultBookRange,
} from "./gtt.js";
import {
  createSettings, applyEnv, createSessionManager, isAuthError, errText, ACCOUNT_IDS,
} from "./session-manager.js";
import {
  createRuntime, runAccounts, runWrite, summarizeOverview, accountReadSchema, accountOneSchema,
} from "./accounts-runtime.js";
import { createPinsWebClient, pinsErrText } from "./pins-web.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = path.resolve(__dirname, "../.env");

// Explicit path so dotenv works regardless of what cwd Claude Desktop uses
dotenv.config({ path: ENV_PATH });

// ── Config ───────────────────────────────────────────────────────────

const AUTH_PORT = parseInt(process.env.AUTH_PORT || "9080", 10);

// Multi-account support: "default" (non-PINS) and "pins"
// Each account can have its own API key/secret or share the same ones.
// .env keys: BREEZE_API_KEY, BREEZE_API_SECRET, BREEZE_SESSION_TOKEN (default)
//            BREEZE_API_KEY_PINS, BREEZE_API_SECRET_PINS, BREEZE_SESSION_TOKEN_PINS

const accounts = {};
const settings = createSettings();
applyEnv(accounts, settings, process.env);

// Auto-login / keep-alive manager (creds from BREEZE_USER_ID etc., see session-manager.js)
let runtime = null; // per-account Breeze clients (created below, after the manager)
const sessionMgr = createSessionManager({
  accounts, settings, envPath: ENV_PATH,
  onTokenChanged: (id) => { runtime?.resetClient(id); }, // only THIS account's client is reset
  onKeepAlive: () => runtime?.warmUp(),
});

// READ-ONLY PINS reader via the icicidirect.com website (the Breeze API cannot select PINS).
// Same credentials as Breeze auto-login; its own state/lock/rate cap under logs/.
const pinsWeb = createPinsWebClient({
  creds: () => accounts.default?.creds,
  headless: () => settings.headless,
  debugDir: path.resolve(__dirname, "../logs"),
});

// The active account survives restarts (persisted via the session manager).
let activeAccountId = sessionMgr.getLive();
function activeAccount() { return accounts[activeAccountId]; }

runtime = createRuntime({
  accounts, sessionMgr, BreezeConnect, getActiveId: () => activeAccountId,
  authUrl: () => ensureAuthServerStarted(),
});
const { ensureBreezeClient, callBreeze, cachedBreeze } = runtime;

// ── .env session token watcher ───────────────────────────────────────

let keepAliveStarted = false;

function loadSessionsFromEnv() {
  try {
    const fileEnv = dotenv.parse(fs.readFileSync(ENV_PATH, "utf-8"));
    // File overrides process env; anything only in process env (docker) is kept.
    const prevKeepAlive = settings.keepAliveMinutes;
    const changed = applyEnv(accounts, settings, { ...process.env, ...fileEnv });
    if (keepAliveStarted && settings.keepAliveMinutes !== prevKeepAlive) sessionMgr.startKeepAlive();
    for (const id of changed) {
      runtime.resetClient(id);
      console.error(`🔄 Loaded new ${accounts[id].label} session token from .env`);
    }
  } catch (_) {}
}

loadSessionsFromEnv();
fs.watchFile(ENV_PATH, { interval: 2000 }, (curr, prev) => {
  if (curr.mtimeMs !== prev.mtimeMs) loadSessionsFromEnv();
});

// ── Async .env token persistence ─────────────────────────────────────

async function updateEnvSessionToken(newToken, accountId = activeAccountId) {
  await sessionMgr.persistToken(newToken, accountId);
}

// ── Lazy embedded auth server ────────────────────────────────────────

let authServerInstance = null;

function buildAuthApp() {
  const app = express();
  app.use(express.json({ limit: "64kb" }));
  app.use(express.urlencoded({ extended: true, limit: "64kb" }));

  app.get("/", (_, res) => {
    res.json({
      status: "running",
      session_active: runtime.isActive(activeAccountId),
      login: "/login",
      docs: "GET /login → ICICI Breeze OAuth → auto-captures session to .env",
    });
  });

  app.get("/login", (_, res) => {
    const acct = activeAccount();
    if (!acct.apiKey) return res.status(500).send(`${acct.label} API key not set`);
    const encodedKey = encodeURIComponent(acct.apiKey);
    const loginUrl = `https://api.icicidirect.com/apiuser/login?api_key=${encodedKey}`;
    console.error(`🔑 Login for ${acct.label} account (${activeAccountId})`);
    console.error(`🔑 OAuth login initiated → ${loginUrl}`);
    res.redirect(loginUrl);
  });

  // ICICI redirects back with session_token
  app.post("/callback", async (req, res) => {
    const sessionToken = req.query.apisession ||
      req.query.session_token ||
      req.query.api_session ||
      req.body.apisession ||
      req.body.session_token ||
      req.body.api_session;
    if (!sessionToken) {
      return res.status(400).json({
        error: "No session token received",
        query: req.query,
        body: req.body,
      });
    }
    console.error("✅ Session token received from ICICI callback");
    try {
      await updateEnvSessionToken(sessionToken);
      await ensureBreezeClient();
      res.send(`
        <html><body style="font-family:sans-serif;text-align:center;padding:60px">
          <h1 style="color:green">✅ Breeze Session Active!</h1>
          <p>Session token saved to <code>.env</code>.</p>
          <p>You can close this tab and call <code>stop_auth_server</code> to release port ${AUTH_PORT}.</p>
        </body></html>
      `);
    } catch (e) {
      console.error("❌ Session generation failed:", e.message);
      res.status(500).send(`
        <html><body style="font-family:sans-serif;text-align:center;padding:60px">
          <h1 style="color:red">❌ Session Failed</h1>
          <p>${e.message}</p>
          <p><a href="/login">Try again</a></p>
        </body></html>
      `);
    }
  });

  // Also handle GET callback (some redirect configs use GET)
  app.get("/callback", async (req, res) => {
    const sessionToken = req.query.apisession || req.query.session_token || req.query.api_session;
    if (!sessionToken) {
      return res.status(400).json({ error: "No session token in query", query: req.query });
    }
    console.error("✅ Session token received via GET callback");
    try {
      await updateEnvSessionToken(sessionToken);
      await ensureBreezeClient();
      res.send(`
        <html><body style="font-family:sans-serif;text-align:center;padding:60px">
          <h1 style="color:green">✅ Breeze Session Active!</h1>
          <p>Session token saved to <code>.env</code>. You can close this tab.</p>
        </body></html>
      `);
    } catch (e) {
      res.status(500).send(`<h1 style="color:red">❌ ${e.message}</h1><p><a href="/login">Try again</a></p>`);
    }
  });

  app.get("/status", (_, res) => {
    res.json({
      session_active: runtime.isActive(activeAccountId),
      session_token_set: !!activeAccount().sessionToken,
      api_key_set: !!activeAccount().apiKey,
    });
  });

  return app;
}

function startAuthServer() {
  if (authServerInstance) return authServerInstance;
  const app = buildAuthApp();

  // Use HTTP — ICICI redirect URI is configured as http://localhost:<port>/callback.
  const httpServer = http.createServer(app);

  httpServer.listen(AUTH_PORT, () => {
    console.error(`🔐 Auth server listening on port ${AUTH_PORT}`);
  });
  httpServer.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.error(`ℹ️  Port ${AUTH_PORT} already in use`);
    } else {
      console.error(`⚠️  Auth server error: ${err.message}`);
    }
  });

  authServerInstance = {
    app,
    httpServer,
    loginUrl: `http://localhost:${AUTH_PORT}/login`,
    callbackUrl: `http://localhost:${AUTH_PORT}/callback`,
    startedAt: new Date().toISOString(),
  };
  return authServerInstance;
}

function ensureAuthServerStarted() {
  return startAuthServer().loginUrl;
}

function stopAuthServer() {
  if (!authServerInstance) return false;
  const { httpServer } = authServerInstance;
  authServerInstance = null;
  try { if (typeof httpServer.closeAllConnections === "function") httpServer.closeAllConnections(); } catch (_) {}
  try { httpServer.close(); } catch (_) {}
  return true;
}

// ── Cache TTLs (ms). Shared via ~/.cache/mcp-servers/ across bots/runs. ──
const TTL = {
  // Live market data
  quotes:           30_000,   // 30 s
  option_chain:     60_000,   // 1 min (has live prices/greeks)
  // Account snapshot
  funds:           300_000,   // 5 min
  margins:         300_000,
  portfolio_pos:   300_000,
  orders:          120_000,   // 2 min
  gtt_book:         30_000,   // 30 s (invalidated on GTT place/modify/cancel)
  trades:          120_000,
  margin_calc:      60_000,   // 1 min (price-dependent)
  // Semi-static
  historical:   21_600_000,   // 6 h (completed bars)
  portfolio_hdg: 3_600_000,   // 1 h
  demat:         3_600_000,
  customer:      3_600_000,
  // Very stable
  names:        86_400_000,   // 24 h (instrument master)
};

// ── MCP Server ───────────────────────────────────────────────────────

const server = new McpServer({
  name: "breeze-connect-mcp",
  version: "2.0.0",
});

function ok(data) {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}
function err(message) {
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

// ── Account & Portfolio tools ────────────────────────────────────────

const ACCT_NOTE = "Optional `account`: 'default' | 'pins' | 'both' (both = queried in parallel, returns {default, pins}; one failing does not fail the other). Defaults to the active account.";
const readAcct = (spec, fn, extra) => runAccounts(spec, activeAccountId, fn, { unavailable: (id) => sessionMgr.exclusiveUnavailable(id), ...extra });

server.tool(
  "get_customer_details",
  `Retrieve customer account details, profile, segments, exchange status, and last login time. ${ACCT_NOTE}`,
  { account: accountReadSchema },
  async ({ account }) => {
    try {
      return ok(await readAcct(account, (id) => cachedBreeze(["customerDetails", id], TTL.customer,
        b => b.getCustomerDetails(accounts[id].sessionToken), { account: id })));
    } catch (e) { return err(errText(e)); }
  }
);

server.tool(
  "get_funds",
  `Get available funds and margin details including bank balance, allocated amounts for equity/FNO/commodity/currency, and blocked amounts. ${ACCT_NOTE}`,
  { account: accountReadSchema },
  async ({ account }) => {
    try { return ok(await readAcct(account, (id) => cachedBreeze(["funds", id], TTL.funds, b => b.getFunds(), { account: id }))); }
    catch (e) { return err(errText(e)); }
  }
);

server.tool(
  "get_margins",
  `Get margin details for a specific exchange including cash limit, allocated amount, blocked by trade. ${ACCT_NOTE}`,
  { exchangeCode: z.enum(["NSE", "NFO"]).describe("Exchange code"), account: accountReadSchema },
  async ({ exchangeCode, account }) => {
    try { return ok(await readAcct(account, (id) => cachedBreeze(["margins", id, exchangeCode], TTL.margins, b => b.getMargins(exchangeCode), { account: id }))); }
    catch (e) { return err(errText(e)); }
  }
);

server.tool(
  "margin_calculator",
  "Calculate margin requirements for potential trades (read-only, does not execute). Returns span margin, non-span margin, order value, and total margin required. Optional `account`: 'default' | 'pins' (not 'both'); defaults to the active account.",
  {
    list_of_positions: z.array(z.object({
      strike_price: z.string().describe("Strike price (0 for futures)"),
      quantity: z.string().describe("Quantity"),
      right: z.enum(["call", "put", "others"]).describe("call, put, or others"),
      product: z.enum(["futures", "options"]).describe("futures or options"),
      action: z.enum(["buy", "sell"]).describe("buy or sell"),
      price: z.string().describe("Price"),
      expiry_date: z.string().describe("Expiry date (e.g., 27-Feb-2025)"),
      stock_code: z.string().describe("Stock code (e.g., NIFTY, CNXBAN)"),
    })),
    exchangeCode: z.enum(["NFO", "NSE"]).describe("Exchange code"),
    account: accountOneSchema,
  },
  async ({ list_of_positions, exchangeCode, account }) => {
    try {
      const id = runtime.resolveId(account);
      return ok(await cachedBreeze(["marginCalc", id, list_of_positions, exchangeCode], TTL.margin_calc,
        b => b.marginCalculator(list_of_positions, exchangeCode), { account: id }));
    } catch (e) { return err(errText(e)); }
  }
);

server.tool(
  "get_demat_holdings",
  `Get demat holdings including stock code, ISIN, total quantity, available quantity, and blocked quantity. ${ACCT_NOTE}`,
  { account: accountReadSchema },
  async ({ account }) => {
    try { return ok(await readAcct(account, (id) => cachedBreeze(["dematHoldings", id], TTL.demat, b => b.getDematHoldings(), { account: id }))); }
    catch (e) { return err(errText(e)); }
  }
);

function portfolioHoldingsFor(id, { exchangeCode = "NSE", fromDate, toDate, stockCode, portfolioType } = {}) {
  const now = new Date();
  const oneYearAgo = new Date(now.getFullYear() - 1, now.getMonth(), now.getDate());
  const args = {
    exchangeCode,
    fromDate: fromDate || oneYearAgo.toISOString(),
    toDate: toDate || now.toISOString(),
    stockCode: stockCode || "",
    portfolioType: portfolioType || "",
  };
  return cachedBreeze(["portfolioHoldings", id, args], TTL.portfolio_hdg, b => b.getPortfolioHoldings(args), { account: id });
}

server.tool(
  "get_portfolio_holdings",
  `Get portfolio holdings with optional filters for exchange, date range, stock code, and portfolio type. ${ACCT_NOTE}`,
  {
    exchangeCode: z.enum(["NSE", "BSE", "NFO"]).describe("Exchange code").default("NSE"),
    fromDate: z.string().describe("From date in ISO 8601 format").optional(),
    toDate: z.string().describe("To date in ISO 8601 format").optional(),
    stockCode: z.string().describe("Stock code filter").optional(),
    portfolioType: z.string().describe("Portfolio type filter").optional(),
    account: accountReadSchema,
  },
  async ({ account, ...filters }) => {
    try { return ok(await readAcct(account, (id) => portfolioHoldingsFor(id, filters))); }
    catch (e) { return err(errText(e)); }
  }
);

const positionsFor = (id) => cachedBreeze(["portfolioPositions", id], TTL.portfolio_pos, b => b.getPortfolioPositions(), { account: id });

server.tool(
  "get_portfolio_positions",
  `Get current open portfolio positions including stock details, quantity, average price, current price, and PnL. ${ACCT_NOTE}`,
  { account: accountReadSchema },
  async ({ account }) => {
    try { return ok(await readAcct(account, (id) => positionsFor(id))); }
    catch (e) { return err(errText(e)); }
  }
);

// ── PINS account via the ICICI website (READ-ONLY; not Breeze) ──────────

const PINS_WEB_NOTE = "READ-ONLY. Data comes from the icicidirect.com WEBSITE session (headless browser, PINS account selected via the site's Select Account switcher), not from the Breeze API. Cached ~45s; the first call after a session expiry can take 20-60s (website login + TOTP). Never places or touches orders.";
const pinsWebTool = (name, description, method) => server.tool(
  name, `${description} ${PINS_WEB_NOTE}`,
  { refresh: z.boolean().describe("Bypass the 45s cache").optional() },
  async ({ refresh }) => {
    try { return ok(await pinsWeb[method]({ refresh: !!refresh })); }
    catch (e) { return err(pinsErrText(e)); }
  }
);
pinsWebTool("get_pins_portfolio", "Get the PINS account equity portfolio (per holding: sector, symbol, quantities, avg cost, CMP, % change, value at cost/CMP, realized, days and unrealized P&L, P&L %).", "portfolio");
pinsWebTool("get_pins_demat_holdings", "Get the PINS account demat holdings (stock, LTP, market value, allocated/blocked/pledged/mandate/freeze quantities, TOTAL row, demat account id).", "demat");
pinsWebTool("get_pins_funds", "Get the PINS account funds/limits (cash and securities allocation, block for trade, I-Sec margin, current cash/securities/total limit, withheld margin, limit for add margin).", "funds");

/** Breeze PINS data is unusable when the session is missing/invalid/same-as-default/unavailable or every section failed. */
function pinsBreezeUnavailable(entry) {
  if (!entry || entry.error || entry.unavailable) return true;
  if (sessionMgr.sameAccountDetected()) return true;
  if (entry.session && entry.session.valid === false) return true;
  return ["funds", "demat_holdings", "portfolio_holdings"].every((k) => entry[k]?.error);
}

server.tool(
  "get_account_overview",
  "One-call overview per account: session status, funds, demat holdings, portfolio holdings (NSE, last year) and open positions, plus a computed summary (holdings/positions counts; invested/market value totals ONLY when every holdings row has numeric quantity/average_price/current_market_price - best-effort, field names unverified, otherwise null). `account`: 'default' | 'pins' | 'both' (default both). Each section fails independently (returns {error}). When Breeze PINS is unavailable (no/invalid session, same account as default, exclusive mode) and the ICICI website reader is configured, the PINS entry also carries `pins_web` (source: 'website': portfolio, demat_holdings, funds; each section fails independently).",
  { account: accountReadSchema },
  async ({ account }) => {
    try {
      const spec = account || "both";
      const one = async (id) => {
        const sec = (fn) => fn().catch((e) => ({ error: errText(e) }));
        const check = await sessionMgr.isTokenValid(id).catch(() => "unknown");
        const [funds, demat, holdings, positions] = await Promise.all([
          sec(() => cachedBreeze(["funds", id], TTL.funds, b => b.getFunds(), { account: id })),
          sec(() => cachedBreeze(["dematHoldings", id], TTL.demat, b => b.getDematHoldings(), { account: id })),
          sec(() => portfolioHoldingsFor(id)),
          sec(() => positionsFor(id)),
        ]);
        return {
          label: accounts[id].label,
          session: { ...sessionMgr.describe(id), valid: check === "valid" ? true : check === "invalid" || check === "no_token" ? false : null, check_result: check },
          funds, demat_holdings: demat, portfolio_holdings: holdings, portfolio_positions: positions,
          summary: summarizeOverview({ portfolioHoldings: holdings, demat, positions }),
        };
      };
      const out = await runAccounts(spec, activeAccountId, one, { unavailable: (id) => sessionMgr.exclusiveUnavailable(id) });
      if (pinsWeb.isConfigured() && (spec === "pins" || spec === "both")) {
        const entry = spec === "both" ? out.pins : out;
        if (pinsBreezeUnavailable(entry)) {
          const sec = (fn) => fn().catch((e) => ({ error: pinsErrText(e) }));
          const [portfolio, demat, funds] = [await sec(() => pinsWeb.portfolio()), await sec(() => pinsWeb.demat()), await sec(() => pinsWeb.funds())];
          const web = { source: "website", portfolio, demat_holdings: demat, funds };
          if (spec === "both") out.pins = { ...(entry || {}), pins_web: web };
          else return ok({ ...(entry || {}), pins_web: web });
        }
      }
      return ok(out);
    } catch (e) { return err(errText(e)); }
  }
);

// ── Market Data tools (account-independent data; `account` picks which session is used) ──

const ACCT_ONE_NOTE = "Optional `account`: 'default' | 'pins' (which session to use; defaults to the active account).";

server.tool(
  "get_quotes",
  `Get live market quotes for stocks/instruments including LTP, open, high, low, close, volume. ${ACCT_ONE_NOTE}`,
  {
    stockCode: z.string().describe("Stock symbol (e.g., ITC, RELIND, NIFTY)"),
    exchangeCode: z.enum(["NSE", "BSE", "NFO"]).describe("Exchange code"),
    expiryDate: z.string().describe("Expiry date for F&O in ISO 8601 format").optional(),
    productType: z.enum(["cash", "futures", "options"]).describe("Product type").optional(),
    right: z.enum(["call", "put", "others"]).describe("For options").optional(),
    strikePrice: z.string().describe("Strike price for options").optional(),
    account: accountOneSchema,
  },
  async ({ account, ...args }) => {
    try { return ok(await cachedBreeze(["quotes", args], TTL.quotes, b => b.getQuotes(args), { account })); }
    catch (e) { return err(errText(e)); }
  }
);

server.tool(
  "get_option_chain_quotes",
  `Get option chain data for a stock including all strikes, premiums, Greeks, open interest, and volume. ${ACCT_ONE_NOTE}`,
  {
    stockCode: z.string().describe("Underlying stock (e.g., NIFTY, BANKNIFTY)"),
    exchangeCode: z.enum(["NFO"]).describe("Exchange code (typically NFO)"),
    expiryDate: z.string().describe("Expiry date in ISO 8601 format"),
    productType: z.enum(["options"]).describe("Product type"),
    right: z.enum(["call", "put", "all"]).describe("call, put, or all").optional(),
    strikePrice: z.string().describe("Specific strike price").optional(),
    account: accountOneSchema,
  },
  async ({ account, ...args }) => {
    try { return ok(await cachedBreeze(["optionChain", args], TTL.option_chain, b => b.getOptionChainQuotes(args), { account })); }
    catch (e) { return err(errText(e)); }
  }
);

server.tool(
  "get_historical_data",
  `Get historical OHLCV candle data for technical analysis and charting. ${ACCT_ONE_NOTE}`,
  {
    interval: z.enum(["1minute", "5minute", "30minute", "1day"]).describe("Time interval"),
    fromDate: z.string().describe("From date in ISO 8601 format"),
    toDate: z.string().describe("To date in ISO 8601 format"),
    stockCode: z.string().describe("Stock symbol"),
    exchangeCode: z.enum(["NSE", "BSE", "NFO"]).describe("Exchange code"),
    productType: z.enum(["cash", "futures", "options", "btst", "margin"]).describe("Product type"),
    expiryDate: z.string().describe("Expiry date for F&O").optional(),
    right: z.enum(["call", "put", "others"]).describe("For options").optional(),
    strikePrice: z.string().describe("Strike price for options").optional(),
    account: accountOneSchema,
  },
  async ({ account, ...args }) => {
    try { return ok(await cachedBreeze(["historical", args], TTL.historical, b => b.getHistoricalDatav2(args), { account })); }
    catch (e) { return err(errText(e)); }
  }
);

server.tool(
  "get_names",
  `Search for instrument/stock names by partial or full stock code. ${ACCT_ONE_NOTE}`,
  {
    exchangeCode: z.enum(["NSE", "BSE", "NFO"]).describe("Exchange code"),
    stockCode: z.string().describe("Partial or full stock code to search"),
    account: accountOneSchema,
  },
  async ({ exchangeCode, stockCode, account }) => {
    try { return ok(await cachedBreeze(["names", exchangeCode, stockCode], TTL.names, b => b.getNames({ exchange: exchangeCode, stockCode }), { account })); }
    catch (e) { return err(errText(e)); }
  }
);

// ── Order tracking (read-only) ───────────────────────────────────────

server.tool(
  "get_order_list",
  `Get list of orders within a date range (max 10 days). ${ACCT_NOTE}`,
  {
    exchangeCode: z.enum(["NSE", "BSE", "NFO"]).describe("Exchange code"),
    fromDate: z.string().describe("From date in ISO 8601 format"),
    toDate: z.string().describe("To date in ISO 8601 format"),
    account: accountReadSchema,
  },
  async ({ account, ...args }) => {
    try { return ok(await readAcct(account, (id) => cachedBreeze(["orderList", id, args], TTL.orders, b => b.getOrderList(args), { account: id }))); }
    catch (e) { return err(errText(e)); }
  }
);

server.tool(
  "get_order_detail",
  `Get detailed information for a specific order by order ID. ${ACCT_NOTE}`,
  {
    exchangeCode: z.enum(["NSE", "BSE", "NFO"]).describe("Exchange code"),
    orderId: z.string().describe("Order ID"),
    account: accountReadSchema,
  },
  async ({ exchangeCode, orderId, account }) => {
    try { return ok(await readAcct(account, (id) => cachedBreeze(["orderDetail", id, exchangeCode, orderId], TTL.orders, b => b.getOrderDetail({ exchangeCode, orderId }), { account: id }))); }
    catch (e) { return err(errText(e)); }
  }
);

server.tool(
  "get_trade_list",
  `Get executed trade history with optional filters. ${ACCT_NOTE}`,
  {
    fromDate: z.string().describe("From date in ISO 8601 format"),
    toDate: z.string().describe("To date in ISO 8601 format"),
    exchangeCode: z.enum(["NSE", "BSE", "NFO"]).describe("Exchange code"),
    productType: z.enum(["cash", "futures", "options"]).describe("Product type filter").optional(),
    action: z.enum(["buy", "sell"]).describe("Trade action filter").optional(),
    stockCode: z.string().describe("Stock code filter").optional(),
    account: accountReadSchema,
  },
  async ({ account, ...args }) => {
    try { return ok(await readAcct(account, (id) => cachedBreeze(["tradeList", id, args], TTL.trades, b => b.getTradeList(args), { account: id }))); }
    catch (e) { return err(errText(e)); }
  }
);

server.tool(
  "get_trade_detail",
  `Get detailed information for a specific executed trade. ${ACCT_NOTE}`,
  {
    exchangeCode: z.enum(["NSE", "BSE", "NFO"]).describe("Exchange code"),
    orderId: z.string().describe("Order ID"),
    account: accountReadSchema,
  },
  async ({ exchangeCode, orderId, account }) => {
    try { return ok(await readAcct(account, (id) => cachedBreeze(["tradeDetail", id, exchangeCode, orderId], TTL.trades, b => b.getTradeDetail({ exchangeCode, orderId }), { account: id }))); }
    catch (e) { return err(errText(e)); }
  }
);

// ── Order execution tools ────────────────────────────────────────────
// Every write acts on exactly ONE account ('default' | 'pins', never 'both'),
// defaults to the active account and echoes {account, label} in the response.

const WRITE_NOTE = "Optional `account`: 'default' | 'pins' (NOT 'both'); defaults to the active account. The response always includes `account` and `label`. PINS writes are refused if PINS and default resolve to the same ICICI account.";

async function writeTool(account, run) {
  const r = await runWrite(account, activeAccountId, accounts, run);
  return r.ok ? ok(r.data) : err(r.message);
}

server.tool(
  "place_order",
  `Place a new order (market, limit, or stop-loss) on NSE/BSE/NFO. ${WRITE_NOTE}`,
  {
    stockCode: z.string().describe("Stock symbol (e.g., ITC, RELIND, NIFTY)"),
    exchangeCode: z.enum(["NSE", "BSE", "NFO"]).describe("Exchange code"),
    product: z.enum(["cash", "futures", "options", "optionplus", "btst", "margin"]).describe("Product type"),
    action: z.enum(["buy", "sell"]).describe("Buy or sell"),
    orderType: z.enum(["limit", "market", "stoploss"]).describe("Order type"),
    quantity: z.string().describe("Quantity"),
    price: z.string().describe("Price (0 for market orders)"),
    validity: z.enum(["day", "ioc", "vtc"]).describe("Order validity"),
    stoploss: z.string().describe("Stop loss price").optional(),
    disclosedQuantity: z.string().describe("Disclosed quantity").optional(),
    expiryDate: z.string().describe("Expiry date for F&O in ISO 8601").optional(),
    right: z.enum(["call", "put", "others"]).describe("For options").optional(),
    strikePrice: z.string().describe("Strike price for options").optional(),
    userRemark: z.string().describe("User remark/tag for the order").optional(),
    validityDate: z.string().describe("Validity date for VTC orders").optional(),
    account: accountOneSchema,
  },
  async ({ account, ...args }) => writeTool(account, (id) => callBreeze(b => b.placeOrder(args), { write: true, account: id }))
);

server.tool(
  "modify_order",
  `Modify an existing open order. ${WRITE_NOTE}`,
  {
    orderId: z.string().describe("Order ID to modify"),
    exchangeCode: z.enum(["NSE", "BSE", "NFO"]).describe("Exchange code"),
    orderType: z.enum(["limit", "market", "stoploss"]).describe("New order type").optional(),
    quantity: z.string().describe("New quantity").optional(),
    price: z.string().describe("New price").optional(),
    validity: z.enum(["day", "ioc", "vtc"]).describe("New validity").optional(),
    stoploss: z.string().describe("New stop loss").optional(),
    disclosedQuantity: z.string().describe("New disclosed quantity").optional(),
    validityDate: z.string().describe("New validity date").optional(),
    account: accountOneSchema,
  },
  async ({ account, ...args }) => writeTool(account, (id) => callBreeze(b => b.modifyOrder(args), { write: true, account: id }))
);

server.tool(
  "cancel_order",
  `Cancel a pending order. ${WRITE_NOTE}`,
  {
    exchangeCode: z.enum(["NSE", "BSE", "NFO"]).describe("Exchange code"),
    orderId: z.string().describe("Order ID to cancel"),
    account: accountOneSchema,
  },
  async ({ exchangeCode, orderId, account }) => writeTool(account, (id) => callBreeze(b => b.cancelOrder({ exchangeCode, orderId }), { write: true, account: id }))
);

server.tool(
  "square_off",
  `Square off (close) an open position. ${WRITE_NOTE}`,
  {
    stockCode: z.string().describe("Stock symbol"),
    exchangeCode: z.enum(["NSE", "BSE", "NFO"]).describe("Exchange code"),
    quantity: z.string().describe("Quantity to square off"),
    price: z.string().describe("Price (0 for market)"),
    action: z.enum(["buy", "sell"]).describe("Reverse action to close position"),
    orderType: z.enum(["limit", "market", "stoploss"]).describe("Order type"),
    validity: z.enum(["day", "ioc"]).describe("Validity"),
    productType: z.enum(["cash", "futures", "options", "optionplus", "btst", "margin"]).describe("Product type").optional(),
    expiryDate: z.string().describe("Expiry date for F&O").optional(),
    right: z.enum(["call", "put", "others"]).describe("For options").optional(),
    strikePrice: z.string().describe("Strike price").optional(),
    stoploss: z.string().describe("Stop loss price").optional(),
    disclosedQuantity: z.string().describe("Disclosed quantity").optional(),
    tradePassword: z.string().describe("Trade password if required").optional(),
    account: accountOneSchema,
  },
  async ({ account, ...args }) => writeTool(account, (id) => callBreeze(b => b.squareOff(args), { write: true, account: id }))
);

// ── GTT (Good Till Triggered) orders — signed REST, not in the SDK ───

const GTT_NOTE = "Operates on `account` ('default' | 'pins', never 'both'; default = ACTIVE account — check get_active_account). The response echoes `account` and `label`. NFO futures/options only; limit prices only (no market orders).";
const GTT_PREFIX = "breeze-gtt";
const price = z.union([z.string(), z.number()]).transform(String);
const gttLeg = z.object({
  gtt_leg_type: z.enum(["target", "stoploss"]).describe("Leg type (required for three-leg)").optional(),
  action: z.enum(["buy", "sell"]).describe("Order action when triggered"),
  limit_price: price.describe("Limit price"),
  trigger_price: price.describe("Trigger price"),
});
const legsSchema = z.array(gttLeg).describe("Legs: three-leg needs exactly one target and one stoploss; single-leg exactly one item");

// Build the body first (validation errors must not touch the session), then
// send via callBreeze. Writes are never cached and clear the GTT book cache.
async function gttWrite(method, body, id) {
  const r = await callBreeze(b => gttRequest(b, method, body), { write: true, account: id });
  if (gttSucceeded(r)) invalidate(GTT_PREFIX);
  return r;
}

server.tool(
  "gtt_place_three_leg",
  `Place a REAL three-leg GTT (cover OCO) order: a fresh limit entry plus one target and one stoploss leg. ${GTT_NOTE}`,
  {
    exchange_code: z.enum(["NFO"]).describe("Exchange code (NFO only)"),
    stock_code: z.string().describe("Stock/index symbol (e.g., NIFTY)"),
    product: z.enum(["futures", "options"]).describe("Product type"),
    quantity: z.union([z.string(), z.number()]).transform(String).describe("Quantity (integer > 0)"),
    expiry_date: z.string().describe("Expiry date ISO 8601, e.g. 2025-03-06T06:00:00.00Z"),
    right: z.enum(["call", "put", "others"]).describe("call/put for options, others for futures"),
    strike_price: price.describe("Strike price (0 for futures)").optional(),
    fresh_order_action: z.enum(["buy", "sell"]).describe("Entry order action"),
    fresh_order_price: price.describe("Entry limit price"),
    index_or_stock: z.enum(["index", "stock"]).describe("Underlying kind"),
    trade_date: z.string().describe("Trade date ISO 8601").optional(),
    order_details: legsSchema,
    account: accountOneSchema,
  },
  async ({ account, ...args }) => writeTool(account, (id) => {
    const body = buildThreeLegPlace({ ...args, trade_date: args.trade_date ?? new Date().toISOString() });
    return gttWrite("POST", body, id);
  })
);

server.tool(
  "gtt_place_single_leg",
  `Place a REAL single-leg GTT order. ${GTT_NOTE} UNVERIFIED: the single-leg order_details shape is not documented; by default one item {action, limit_price, trigger_price} is sent with gtt_leg_type omitted (set gtt_leg_type on the leg only if ICICI requires it).`,
  {
    exchange_code: z.enum(["NFO"]).describe("Exchange code (NFO only)"),
    stock_code: z.string().describe("Stock/index symbol (e.g., NIFTY)"),
    product: z.enum(["futures", "options"]).describe("Product type"),
    quantity: z.union([z.string(), z.number()]).transform(String).describe("Quantity (integer > 0)"),
    expiry_date: z.string().describe("Expiry date ISO 8601, e.g. 2025-03-06T06:00:00.00Z"),
    right: z.enum(["call", "put", "others"]).describe("call/put for options, others for futures"),
    strike_price: price.describe("Strike price (0 for futures)").optional(),
    index_or_stock: z.enum(["index", "stock"]).describe("Underlying kind"),
    trade_date: z.string().describe("Trade date ISO 8601").optional(),
    order_details: legsSchema,
    account: accountOneSchema,
  },
  async ({ account, ...args }) => writeTool(account, (id) => {
    const body = buildSingleLegPlace({ ...args, trade_date: args.trade_date ?? new Date().toISOString() });
    return gttWrite("POST", body, id);
  })
);

server.tool(
  "gtt_modify_order",
  `Modify a REAL pending GTT order's legs. ${GTT_NOTE}`,
  {
    exchange_code: z.enum(["NFO"]).describe("Exchange code (NFO only)"),
    gtt_order_id: z.string().describe("GTT order ID"),
    leg_type: z.enum(["three_leg", "single"]).describe("three_leg (cover_oco) or single"),
    order_details: legsSchema,
    account: accountOneSchema,
  },
  async ({ leg_type, account, ...rest }) => writeTool(account, (id) => {
    const body = buildModify({ ...rest, gtt_type: leg_type === "single" ? "single" : "cover_oco" });
    return gttWrite("PUT", body, id);
  })
);

server.tool(
  "gtt_cancel_order",
  `Cancel a REAL pending GTT order. ${GTT_NOTE}`,
  {
    exchange_code: z.enum(["NFO"]).describe("Exchange code (NFO only)"),
    gtt_order_id: z.string().describe("GTT order ID to cancel"),
    account: accountOneSchema,
  },
  async ({ account, ...args }) => writeTool(account, (id) => gttWrite("DELETE", buildCancel(args), id))
);

server.tool(
  "gtt_order_book",
  `List GTT orders in a date range (max 10 days; defaults to the last 10 days ending today). Read-only, cached 30s per account. ${ACCT_NOTE} NFO futures/options only.`,
  {
    exchange_code: z.enum(["NFO"]).describe("Exchange code (NFO only)"),
    from_date: z.string().describe("From date ISO 8601 (default today-9d)").optional(),
    to_date: z.string().describe("To date ISO 8601 (default today)").optional(),
    account: accountReadSchema,
  },
  async ({ account, ...args }) => {
    try {
      const d = defaultBookRange();
      const body = buildOrderBook({ ...args, from_date: args.from_date ?? d.from_date, to_date: args.to_date ?? d.to_date });
      return ok(await readAcct(account, (id) => cachedBreeze(["gttBook", id, body], TTL.gtt_book, b => gttRequest(b, "GET", body), { prefix: GTT_PREFIX, account: id, shouldCache: gttSucceeded })));
    } catch (e) { return err(errText(e)); }
  }
);

// ── Auth server lifecycle tools ──────────────────────────────────────

server.tool(
  "start_auth_server",
  "Start the embedded OAuth helper on port 9080 so you can complete the ICICI Breeze login flow. Returns the login URL.",
  {},
  async () => {
    try {
      const inst = startAuthServer();
      return ok({
        status: "running",
        login_url: inst.loginUrl,
        callback_url: inst.callbackUrl,
        started_at: inst.startedAt,
      });
    } catch (e) { return err(errText(e)); }
  }
);

server.tool(
  "stop_auth_server",
  "Stop the embedded OAuth helper and release port 9080.",
  {},
  async () => {
    const wasRunning = stopAuthServer();
    return ok({ status: wasRunning ? "stopped" : "not_running" });
  }
);

// ── Account switching tools ──────────────────────────────────────────

server.tool(
  "get_active_account",
  "Show which ICICI account is currently active (default/non-PINS or PINS), and per-account client/session state. Both accounts keep independent clients; switching does not tear the other one down (unless ICICI is in exclusive-session mode, see get_session_status).",
  {},
  async () => {
    const acct = activeAccount();
    const mode = sessionMgr.modeInfo();
    return ok({
      active_account: activeAccountId,
      label: acct.label,
      session_active: runtime.isActive(activeAccountId),
      session_token_set: !!acct.sessionToken,
      api_key_set: !!acct.apiKey,
      session_mode: mode.session_mode,
      live_account: mode.live_account,
      available_accounts: Object.entries(accounts).map(([id, a]) => ({
        id,
        label: a.label,
        session_token_set: !!a.sessionToken,
        api_key_set: !!a.apiKey,
        client: runtime.clientState(id),
      })),
    });
  }
);

server.tool(
  "switch_account",
  "Switch the ACTIVE account (default for tools that omit `account`): 'default' (non-PINS) or 'pins'. Clients of both accounts stay independent. If the target has no/expired token and auto-login is configured it logs in automatically (instrument download can take ~15s). In exclusive-session mode (ICICI allows one session per API key) this logs the other account out; automatic switches are capped (20/day, 1 per 2 min).",
  {
    account: z.enum(["default", "pins"]).describe("Account to switch to: 'default' (non-PINS) or 'pins' (PINS)"),
  },
  async ({ account }) => {
    const wasActive = activeAccountId === account && runtime.isActive(account);
    activeAccountId = account;
    if (!sessionMgr.isExclusive()) sessionMgr.setLive(account);
    const acct = activeAccount();
    const exclusive = sessionMgr.isExclusive();
    if (wasActive && !exclusive) return ok({ status: "already_active", account: activeAccountId, label: acct.label });

    if (exclusive) {
      const sw = await sessionMgr.switchTo(account);
      if (!sw.ok) {
        return ok({ status: "switched_but_login_failed", account, label: acct.label, session_mode: "exclusive", message: `Active account is ${acct.label}, but switching the live ICICI session failed: ${sw.message || sw.status}`, next_allowed_attempt_at: sw.nextAllowedAttemptAt || null });
      }
    } else if (sessionMgr.isConfigured(account) && (!acct.sessionToken || (await sessionMgr.isTokenValid(account)) === "invalid")) {
      // Missing or expired token + auto-login configured => log in now.
      const r = await sessionMgr.refreshAccount(account, { force: true });
      if (!r.ok) {
        return ok({
          status: "switched_but_login_failed",
          account: activeAccountId,
          label: acct.label,
          message: `Switched to ${acct.label}, but auto-login failed: ${r.message || r.status}`,
          next_allowed_attempt_at: r.nextAllowedAttemptAt || null,
        });
      }
    }
    if (!acct.sessionToken) {
      const url = ensureAuthServerStarted();
      return ok({
        status: "switched_but_no_token",
        account: activeAccountId,
        label: acct.label,
        message: `Switched to ${acct.label}, but no session token is set. Login at ${url} and select your ${acct.label} account.`,
        login_url: url,
      });
    }
    try {
      await ensureBreezeClient(account);
      return ok({ status: "switched_and_connected", account: activeAccountId, label: acct.label, session_mode: sessionMgr.modeInfo().session_mode });
    } catch (e) {
      return err(`Switched to ${acct.label} but session failed: ${errText(e)}`);
    }
  }
);

// ── Session management tools ─────────────────────────────────────────

server.tool(
  "get_session_status",
  "Show session health for both ICICI accounts (default/non-PINS and PINS): token set, live validity check (lightweight, no instrument download), auto-login configuration, last login/check times, last error, next allowed login attempt, login counts vs the 24h rate guard, per-account client state; plus session_mode ('unknown' | 'exclusive') with its evidence and the live account, same_account_detected, and who runs the keep-alive (refresher: container|self). `pins_web` reports the ICICI website session used by the get_pins_* tools (logged_in, last_login_at, last_error, logins_last_24h, account_selected; no live check, no login).",
  {},
  async () => {
    try {
      const out = {};
      for (const id of ACCOUNT_IDS) {
        const check = await sessionMgr.isTokenValid(id);
        out[id] = {
          label: accounts[id].label,
          ...sessionMgr.describe(id),
          client: runtime.clientState(id),
          valid: check === "valid" ? true : check === "invalid" || check === "no_token" ? false : null,
          check_result: check,
        };
      }
      return ok({
        active_account: activeAccountId,
        keepalive_minutes: settings.keepAliveMinutes,
        auto_login_enabled: settings.autoLoginFlag,
        ...sessionMgr.modeInfo(),
        refresher: sessionMgr.refresherInfo(),
        pins_web: pinsWeb.status(),
        accounts: out,
      });
    } catch (e) { return err(errText(e)); }
  }
);

server.tool(
  "refresh_session",
  "Check an account's session and re-login automatically (headless browser + TOTP) if it is invalid. force=true re-logins even if the session still looks valid. Respects lockout-safe backoff after failures and a hard cap of 6 auto-logins/account/24h. reset_mode=true clears the detected exclusive-session mode and its evidence first. In exclusive mode, refreshing the non-live account is a switch (capped).",
  {
    account: z.enum(["default", "pins", "all"]).describe("Account to refresh"),
    force: z.boolean().describe("Re-login even if the current session is valid").optional(),
    reset_mode: z.boolean().describe("Clear exclusive-session detection (mode, evidence, switch history)").optional(),
  },
  async ({ account, force, reset_mode }) => {
    try {
      if (reset_mode) sessionMgr.resetMode();
      const ids = account === "all" ? ACCOUNT_IDS : [account];
      const results = {};
      for (const id of ids) {
        if (sessionMgr.isExclusive() && id !== sessionMgr.getLive()) {
          results[id] = account === "all"
            ? { ok: false, status: "exclusive_skipped", message: sessionMgr.exclusiveUnavailable(id) }
            : await sessionMgr.switchTo(id);
        } else results[id] = await sessionMgr.refreshAccount(id, { force: !!force });
      }
      return ok({ results, status: Object.fromEntries(ids.map((id) => [id, sessionMgr.describe(id)])), ...sessionMgr.modeInfo() });
    } catch (e) { return err(errText(e)); }
  }
);

server.tool(
  "preview_order",
  `READ-ONLY: preview brokerage, charges and margin impact for a hypothetical order. This does NOT place an order. ${ACCT_ONE_NOTE}`,
  {
    stockCode: z.string().describe("Stock symbol (e.g., ITC, NIFTY)"),
    exchangeCode: z.enum(["NSE", "BSE", "NFO"]).describe("Exchange code"),
    productType: z.enum(["cash", "futures", "options", "optionplus", "btst", "margin"]).describe("Product type"),
    orderType: z.enum(["limit", "market", "stoploss"]).describe("Order type"),
    price: z.string().describe("Price (0 for market orders)").optional(),
    action: z.enum(["buy", "sell"]).describe("Buy or sell"),
    quantity: z.string().describe("Quantity"),
    expiryDate: z.string().describe("Expiry date for F&O in ISO 8601").optional(),
    right: z.enum(["call", "put", "others"]).describe("For options").optional(),
    strikePrice: z.string().describe("Strike price for options").optional(),
    specialFlag: z.string().describe("Special flag").optional(),
    stoploss: z.string().describe("Stop loss price").optional(),
    orderRateFresh: z.string().describe("Fresh order rate").optional(),
    account: accountOneSchema,
  },
  async ({ account, ...args }) => {
    try { return ok(await callBreeze(b => b.previewOrder(args), { account })); }
    catch (e) { return err(errText(e)); }
  }
);

// ── Graceful shutdown ────────────────────────────────────────────────

let isShuttingDown = false;
function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.error(`Received ${signal}, shutting down Breeze MCP...`);

  try { fs.unwatchFile(ENV_PATH); } catch (_) {}
  try { sessionMgr.stopKeepAlive(); } catch (_) {}

  const killTimer = setTimeout(() => process.exit(0), 3000);
  if (typeof killTimer.unref === "function") killTimer.unref();

  if (authServerInstance?.httpServer) {
    const { httpServer } = authServerInstance;
    authServerInstance = null;
    try { if (typeof httpServer.closeAllConnections === "function") httpServer.closeAllConnections(); } catch (_) {}
    httpServer.close(() => process.exit(0));
  } else {
    process.exit(0);
  }
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGHUP", () => shutdown("SIGHUP"));
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
  shutdown("uncaughtException");
});
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection:", reason);
});

// ── Main ─────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Breeze Connect MCP Server v2.1.0 running on stdio");
  console.error(`Active account: ${activeAccountId} (${activeAccount().label})`);
  console.error(`Default token: ${accounts.default.sessionToken ? "set" : "NOT SET"}`);
  console.error(`PINS token:    ${accounts.pins.sessionToken ? "set" : "NOT SET"}`);
  // Port 9080 belongs to the always-on Docker container (auth daemon + refresher).
  // The embedded helper starts only on demand (start_auth_server or when a manual
  // login URL is needed), or at boot if BREEZE_EMBEDDED_AUTH=true.
  if (/^(1|true|yes|on)$/i.test(process.env.BREEZE_EMBEDDED_AUTH || "")) startAuthServer();
  sessionMgr.startKeepAlive();
  keepAliveStarted = true;
  console.error(`Auto-login: default=${sessionMgr.isConfigured("default") ? "on" : "off"} pins=${sessionMgr.isConfigured("pins") ? "on" : "off"}, keep-alive every ${settings.keepAliveMinutes}m`);
  const acct = activeAccount();
  if (!acct.sessionToken) {
    console.error(`⚠️  No session token for ${acct.label} — login at http://localhost:${AUTH_PORT}/login`);
  }
  // Background-init every client whose token is currently valid (never blocks the MCP).
  runtime.warmUp().catch((e) => console.error(`⚠️  Background session init failed: ${errText(e)}`));
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
