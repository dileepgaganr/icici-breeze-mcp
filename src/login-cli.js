#!/usr/bin/env node
// CLI: npm run login -- --account default|pins|all [--headed] [--force] [--check] [--clear-lock] [--discover] [--reset-mode]
// Logs in headlessly (if needed) and writes the token to .env. Does NOT start
// the MCP server or the port-9080 auth server. Intended for launchd/cron.

import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import { createSettings, applyEnv, createSessionManager, ACCOUNT_IDS, envKeyFor } from "./session-manager.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const o = { account: "all", headed: false, force: false, check: false, clearLock: false, discover: false, resetMode: false, env: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--account") o.account = argv[++i];
    else if (a.startsWith("--account=")) o.account = a.split("=")[1];
    else if (a === "--headed") o.headed = true;
    else if (a === "--force") o.force = true;
    else if (a === "--check") o.check = true;
    else if (a === "--clear-lock") o.clearLock = true;
    else if (a === "--discover") o.discover = true;
    else if (a === "--reset-mode") o.resetMode = true;
    else if (a === "--env") o.env = argv[++i];
    else if (a === "-h" || a === "--help") o.help = true;
    else { console.error(`Unknown argument: ${a}`); o.help = true; o.bad = true; }
  }
  return o;
}

const usage = "Usage: npm run login -- --account default|pins|all [--headed] [--force] [--check] [--clear-lock] [--discover] [--reset-mode] [--env <path>]";

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !["default", "pins", "all"].includes(opts.account)) {
    console.error(usage);
    return opts.bad || !opts.help ? 2 : 0;
  }
  const envPath = path.resolve(opts.env || path.join(__dirname, "../.env"));
  dotenv.config({ path: envPath, override: true });

  const accounts = {};
  const settings = createSettings();
  applyEnv(accounts, settings, process.env);
  if (opts.headed) settings.headless = false;

  const mgr = createSessionManager({ accounts, settings, envPath, log: (m) => console.error(`[login] ${m}`) });
  if (opts.resetMode) {
    const m = mgr.resetMode();
    console.log(`session mode reset: ${m.session_mode}`);
    return 0;
  }
  if (opts.discover) {
    if (opts.account === "all") { console.error("--discover needs a single account: --account default|pins"); return 2; }
    const r = await mgr.discover(opts.account);
    console.log(`${opts.account}: ${r.status}${r.file ? ` - report: ${r.file}` : ""}${r.message && !r.file ? ` - ${r.message}` : ""}`);
    if (r.file) console.log("(nothing saved; no token persisted; not counted toward backoff/rate limits)");
    return r.ok ? 0 : 1;
  }
  const ids = opts.account === "all" ? ACCOUNT_IDS : [opts.account];
  let failed = 0;

  for (const id of ids) {
    const label = accounts[id].label;
    if (opts.clearLock) mgr.resetLock(id);
    if (opts.check) {
      const v = await mgr.isTokenValid(id);
      console.log(`${id} (${label}): ${v}`);
      if (v !== "valid") failed++;
      continue;
    }
    let r;
    if (mgr.isExclusive() && id !== mgr.getLive()) {
      // One session per API key: only the live account is refreshed on "all"; an explicit account is a (capped) switch.
      r = opts.account === "all" ? { ok: true, status: "skipped", message: "exclusive session mode; not the live account" } : await mgr.switchTo(id);
    } else r = await mgr.refreshAccount(id, { force: opts.force });
    const skip = r.status === "not_configured" && opts.account === "all";
    console.log(`${id} (${label}): ${r.status}${r.message ? ` - ${r.message}` : ""}${r.status === "refreshed" ? ` (saved to ${envKeyFor(id)})` : ""}`);
    if (!r.ok && !skip) failed++;
  }
  return failed ? 1 : 0;
}

main().then((c) => process.exit(c), (e) => { console.error(`[login] fatal: ${e?.message || e}`); process.exit(1); });
