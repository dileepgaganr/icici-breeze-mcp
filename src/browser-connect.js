// Browser acquisition for auto-login: shared remote Chromium (Playwright
// run-server) when configured, local launch otherwise / as fallback.
// SECURITY: the ws URL path is a secret token. Never log it; mask everything.

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// <js-api>/src -> ../../../shared-browser/.env  (i.e. js-api/../../shared-browser/.env)
export const HOST_TOKEN_FILE = path.resolve(HERE, "../../../shared-browser/.env");
export const CONTAINER_TOKEN_FILE = "/run/secrets/shared-browser.env";
export const DEFAULT_HOST = "127.0.0.1:3000";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (v) => String(v ?? "").trim();

/** Mask the path (token) of a ws URL: ws://host:3000/<token> -> ws://host:3000/***. */
export function maskWs(ws) {
  try {
    const u = new URL(ws);
    return `${u.protocol}//${u.host}/${u.pathname.length > 1 ? "***" : ""}`;
  } catch (_) { return "ws://***"; }
}

/** Remove the token (and the raw URL) from any message before it is logged/thrown. */
export function scrubMessage(msg, ws) {
  let s = String(msg ?? "");
  try {
    const u = new URL(ws);
    const token = u.pathname.replace(/^\/+/, "");
    if (token) s = s.split(token).join("***");
  } catch (_) { /* ignore */ }
  if (ws) s = s.split(ws).join(maskWs(ws));
  return s;
}

/** Parse BROWSER_TOKEN=... out of a dotenv-style file. Returns "" if unavailable. */
export function readTokenFromFile(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    const m = text.match(/^\s*(?:export\s+)?BROWSER_TOKEN\s*=\s*(.*)$/m);
    if (!m) return "";
    return m[1].trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  } catch (_) { return ""; }
}

/**
 * Resolve the shared-browser ws URL, or null if not configured.
 * Order: BREEZE_BROWSER_WS > SHARED_BROWSER_WS > host + token file.
 * Token file: SHARED_BROWSER_TOKEN_FILE, else /run/secrets/shared-browser.env,
 * else <js-api>/../../shared-browser/.env.
 */
export function resolveBrowserWs(env = process.env, { readToken = readTokenFromFile, exists = fs.existsSync } = {}) {
  const explicit = clean(env.BREEZE_BROWSER_WS) || clean(env.SHARED_BROWSER_WS);
  if (explicit) return explicit;
  const files = clean(env.SHARED_BROWSER_TOKEN_FILE)
    ? [clean(env.SHARED_BROWSER_TOKEN_FILE)]
    : [CONTAINER_TOKEN_FILE, HOST_TOKEN_FILE];
  for (const f of files) {
    if (!exists(f)) continue;
    const token = readToken(f);
    if (token) return `ws://${clean(env.SHARED_BROWSER_HOST) || DEFAULT_HOST}/${token}`;
  }
  return null;
}

/**
 * Open a browser. Returns { browser, remote }.
 * - ws configured: connect (retrying up to connectRetryMs, for startup races);
 *   on failure fall back to a local launch if possible, else BROWSER_UNAVAILABLE.
 * - no ws: local launch (BROWSER_MISSING on failure).
 * `makeError(message, code)` builds the AutoLoginError.
 */
export async function openBrowser({
  pw, ws, launchOpts, makeError, log = () => {},
  connectRetryMs = process.uptime() < 120 ? 30000 : 0, retryDelayMs = 2000, connectTimeoutMs = 15000,
}) {
  const launchLocal = async () => pw.chromium.launch(launchOpts);
  if (!ws) {
    try { return { browser: await launchLocal(), remote: false }; }
    catch (e) { throw makeError(`could not launch Chromium (${String(e.message).split("\n")[0]}). Run \`npx playwright install chromium\` or configure the shared browser (BREEZE_BROWSER_WS).`, "BROWSER_MISSING"); }
  }
  const deadline = Date.now() + connectRetryMs;
  let lastErr;
  for (let attempt = 1; ; attempt++) {
    try {
      const browser = await pw.chromium.connect(ws, { timeout: connectTimeoutMs });
      log(`connected to shared browser ${maskWs(ws)}`);
      return { browser, remote: true };
    } catch (e) {
      lastErr = scrubMessage(String(e?.message || e).split("\n")[0], ws);
      if (Date.now() + retryDelayMs >= deadline) break;
      log(`shared browser not reachable yet (attempt ${attempt}); retrying`);
      await sleep(retryDelayMs);
    }
  }
  log(`could not connect to shared browser ${maskWs(ws)} (${lastErr}); trying local Chromium`);
  try { return { browser: await launchLocal(), remote: false }; }
  catch (e) {
    throw makeError(`shared browser ${maskWs(ws)} unreachable (${lastErr}) and no local Chromium available (${scrubMessage(String(e.message).split("\n")[0], ws)}). Start it: cd shared-browser && docker compose up -d`, "BROWSER_UNAVAILABLE");
  }
}
