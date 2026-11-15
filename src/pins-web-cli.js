#!/usr/bin/env node
// CLI: npm run pins-web -- --check|--login|--portfolio|--demat|--funds [--headed] [--discover] [--force] [--env <path>]
// READ-ONLY reader for the PINS account via the icicidirect.com website. Prints JSON to stdout, logs to stderr.
//   --check      live check of the saved website session (never logs in)
//   --login      ensure a logged-in session with the PINS account selected (logs in only if needed)
//   --portfolio / --demat / --funds   fetch + parse that page (bypasses the 45s cache)
//   --discover   with --login: run the login flow and write sanitized page reports to logs/ (saves nothing, not counted toward limits)
//   --headed     show a local Chromium window instead of the shared headless browser
//   --force      with --login: log in again even if the saved session is valid

import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import { createPinsWebClient, pinsErrText } from "./pins-web.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const usage = "Usage: npm run pins-web -- --check|--login|--portfolio|--demat|--funds [--headed] [--discover] [--force] [--env <path>]";
const ACTIONS = ["check", "login", "portfolio", "demat", "funds"];

function parseArgs(argv) {
  const o = { action: null, headed: false, discover: false, force: false, env: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--") && ACTIONS.includes(a.slice(2))) { if (o.action) { o.bad = true; } o.action = a.slice(2); }
    else if (a === "--headed") o.headed = true;
    else if (a === "--discover") o.discover = true;
    else if (a === "--force") o.force = true;
    else if (a === "--env") o.env = argv[++i];
    else if (a === "-h" || a === "--help") o.help = true;
    else { console.error(`Unknown argument: ${a}`); o.bad = true; }
  }
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help || o.bad || !o.action || (o.discover && o.action !== "login")) {
    console.error(usage + (o.discover && o.action !== "login" ? "\n--discover only works with --login" : ""));
    return o.help ? 0 : 2;
  }
  dotenv.config({ path: path.resolve(o.env || path.join(__dirname, "../.env")), override: true });
  const e = process.env;
  const v = (k) => (e[k] && String(e[k]).trim()) || undefined;
  const client = createPinsWebClient({
    creds: { userId: v("BREEZE_USER_ID"), password: v("BREEZE_PASSWORD"), totpSecret: v("BREEZE_TOTP_SECRET") },
    headless: !o.headed,
    log: (m) => console.error(`[pins-web] ${m}`),
  });
  console.error(`[pins-web] status before: ${JSON.stringify(client.status())}`);
  let out;
  if (o.action === "check") out = await client.check();
  else if (o.action === "login") out = await client.login({ force: o.force, discover: o.discover });
  else out = await client[o.action]({ refresh: true });
  console.log(JSON.stringify(out, null, 2));
  console.error(`[pins-web] status after: ${JSON.stringify(client.status())}`);
  return o.action === "check" && !out.logged_in ? 1 : 0;
}

main().then((c) => process.exit(c), (e) => { if (process.env.PINS_DEBUG) console.error(e?.stack); console.error(`[pins-web] failed: ${pinsErrText(e)}${e?.discoverPath ? `\n[pins-web] report: ${e.discoverPath}` : ""}`); process.exit(1); });
