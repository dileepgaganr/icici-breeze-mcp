// Container entrypoint: the auth daemon (port 9080, /login + /status) PLUS a
// refresher loop that keeps both ICICI sessions alive using the session manager
// (headless Chromium + TOTP). Writes logs/refresher-heartbeat.json so the host
// MCP server knows the container owns re-login. NEVER writes to stdout.

import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import {
  createSettings, applyEnv, createSessionManager, writeHeartbeat, ACCOUNT_IDS,
} from "./session-manager.js";
import { createPinsWebClient, webKeepAliveMinutes } from "./pins-web.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = path.resolve(__dirname, "../.env");
const LOGS_DIR = path.resolve(__dirname, "../logs");
const HEARTBEAT = path.join(LOGS_DIR, "refresher-heartbeat.json");

dotenv.config({ path: ENV_PATH });

const accounts = {};
const settings = createSettings();
applyEnv(accounts, settings, process.env);
const log = (m) => console.error(`[refresher] ${m}`);

const mgr = createSessionManager({
  accounts, settings, envPath: ENV_PATH, debugDir: LOGS_DIR, log,
});

// READ-ONLY PINS website session: refreshed every ICICI_WEB_KEEPALIVE_MINUTES (default 120, 0 = off),
// and only if a PINS tool was used in the last 24h (avoids needless website logins).
const webEveryMin = webKeepAliveMinutes(process.env);
const pinsWeb = createPinsWebClient({
  creds: () => accounts.default?.creds, debugDir: LOGS_DIR, log: (m) => console.error(`[pins-web] ${m}`),
});

let lastCycle = null;
function beat(extra = {}) {
  const accts = {};
  for (const id of ACCOUNT_IDS) accts[id] = { ...mgr.describe(id) };
  writeHeartbeat(HEARTBEAT, { at: new Date().toISOString(), pid: process.pid, keepalive_minutes: settings.keepAliveMinutes, pins_web_keepalive_minutes: webEveryMin, last_cycle_at: lastCycle, ...mgr.modeInfo(), accounts: accts, ...extra });
}

let running = false;
async function cycle() {
  if (running) return;
  running = true;
  try {
    await mgr.keepAliveOnce();
    lastCycle = new Date().toISOString();
  } catch (e) { log(`cycle error: ${e?.message || e}`); }
  finally { running = false; beat(); }
}

// Start the existing auth daemon in this process (it listens on AUTH_PORT).
await import("./auth-daemon.js");

beat({ status: "starting" });
const every = settings.keepAliveMinutes * 60_000;
const first = setTimeout(cycle, 10_000);
const loop = setInterval(cycle, every);
const pulse = setInterval(() => beat(), 60_000); // liveness between cycles

let webRunning = false;
async function webCycle() {
  if (webRunning) return;
  webRunning = true;
  try { const r = await pinsWeb.keepAlive(); log(`pins-web keep-alive: ${r.status}${r.reason ? ` (${r.reason})` : r.message ? ` (${r.message})` : ""}`); }
  catch (e) { log(`pins-web keep-alive error: ${e?.message || e}`); }
  finally { webRunning = false; }
}
const webFirst = webEveryMin > 0 ? setTimeout(webCycle, 90_000) : null;
const webLoop = webEveryMin > 0 ? setInterval(webCycle, webEveryMin * 60_000) : null;
log(`started; first keep-alive in 10s, then every ${settings.keepAliveMinutes}m; PINS website keep-alive ${webEveryMin > 0 ? `every ${webEveryMin}m (only after PINS tool use)` : "off"}`);

let stopping = false;
function stop(signal) {
  if (stopping) return;
  stopping = true;
  log(`${signal} received, shutting down`);
  clearTimeout(first); clearInterval(loop); clearInterval(pulse);
  if (webFirst) clearTimeout(webFirst);
  if (webLoop) clearInterval(webLoop);
  beat({ status: "stopped", at: null }); // at:null => host resumes its own keep-alive
  setTimeout(() => process.exit(0), 500).unref?.();
  process.exit(0);
}
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
process.on("unhandledRejection", (r) => log(`unhandled rejection: ${r?.message || r}`));
