// Lightweight auth daemon — runs as the container's primary process so that
// http://localhost:9080/login is always reachable without a live MCP session.
// It handles the ICICI OAuth redirect and writes the session token to .env.
// The full MCP server (server.js) still runs on demand via `docker exec`.

import express from "express";
import http from "http";
import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = path.resolve(__dirname, "../.env");

dotenv.config({ path: ENV_PATH });

const AUTH_PORT = parseInt(process.env.AUTH_PORT || "9080", 10);
const API_KEY = process.env.BREEZE_API_KEY;
const API_KEY_PINS = process.env.BREEZE_API_KEY_PINS || process.env.BREEZE_API_KEY;

// ICICI's redirect back to /callback carries no account info, so we remember
// which account the most recent /login request was for and use that to route
// the token. Login flows are sequential (one at a time), so this is safe.
let pendingAccount = "default";

async function writeSessionToken(envKey, token) {
  try {
    let env = "";
    try { env = await fs.promises.readFile(ENV_PATH, "utf-8"); } catch (_) {}
    const re = new RegExp(`^${envKey}=.*$`, "m");
    if (re.test(env)) {
      env = env.replace(re, `${envKey}=${token}`);
    } else {
      env += (env.endsWith("\n") || env === "" ? "" : "\n") + `${envKey}=${token}\n`;
    }
    await fs.promises.writeFile(ENV_PATH, env);
    console.error(`✅ ${envKey} updated in .env`);
  } catch (e) {
    console.error("⚠️  Could not update .env:", e.message);
  }
}

const app = express();
app.use(express.json({ limit: "64kb" }));
app.use(express.urlencoded({ extended: true, limit: "64kb" }));

app.get("/", (_, res) => {
  res.json({
    status: "running",
    pending_login_account: pendingAccount,
    endpoints: { login: "/login", login_pins: "/login?account=pins", callback: "/callback", status: "/status" },
  });
});

// /login?account=pins  → PINS account login
// /login               → default account login
app.get("/login", (req, res) => {
  const isPins = req.query.account === "pins";
  const key = isPins ? API_KEY_PINS : API_KEY;
  if (!key) return res.status(500).send(`API key not set for ${isPins ? "PINS" : "default"} account`);
  pendingAccount = isPins ? "pins" : "default";
  const loginUrl = `https://api.icicidirect.com/apiuser/login?api_key=${encodeURIComponent(key)}`;
  console.error(`🔑 Redirecting to ICICI login (${isPins ? "PINS" : "default"}) → ${loginUrl}`);
  res.redirect(loginUrl);
});

async function handleCallback(req, res) {
  const sessionToken =
    req.query.apisession || req.query.session_token || req.query.api_session ||
    req.body?.apisession || req.body?.session_token || req.body?.api_session;

  if (!sessionToken) {
    return res.status(400).json({ error: "No session token received", query: req.query });
  }

  // ICICI's redirect doesn't say which account this is for, so we route based
  // on whichever account the last /login request set (see pendingAccount above).
  const isPins = pendingAccount === "pins";
  const envKey = isPins ? "BREEZE_SESSION_TOKEN_PINS" : "BREEZE_SESSION_TOKEN";
  console.error(`✅ Session token received for ${isPins ? "PINS" : "default"} account`);
  await writeSessionToken(envKey, sessionToken);

  res.send(`
    <html><body style="font-family:sans-serif;text-align:center;padding:60px">
      <h1 style="color:green">✅ Session Token Captured!</h1>
      <p>Account: <b>${isPins ? "PINS" : "Default (Non-PINS)"}</b></p>
      <p>Token saved to <code>.env</code> as <code>${envKey}</code>.</p>
      <p>The MCP server will pick it up automatically on the next tool call.</p>
    </body></html>
  `);
}

app.get("/callback", handleCallback);
app.post("/callback", handleCallback);

app.get("/status", async (_, res) => {
  let env = "";
  try { env = await fs.promises.readFile(ENV_PATH, "utf-8"); } catch (_) {}
  const tokenSet = (key) => {
    const m = env.match(new RegExp(`^${key}=(.*)$`, "m"));
    return !!(m && m[1].trim());
  };
  res.json({
    status: "running",
    port: AUTH_PORT,
    pending_login_account: pendingAccount,
    accounts: {
      default: { api_key_set: !!API_KEY, session_token_set: tokenSet("BREEZE_SESSION_TOKEN") },
      pins: { api_key_set: !!API_KEY_PINS, session_token_set: tokenSet("BREEZE_SESSION_TOKEN_PINS") },
    },
  });
});

const server = http.createServer(app);
server.listen(AUTH_PORT, () => {
  console.error(`🔐 Breeze auth daemon listening on http://localhost:${AUTH_PORT}`);
  console.error(`🔗 Login: http://localhost:${AUTH_PORT}/login`);
});
server.on("error", (err) => {
  console.error(`⚠️  Auth daemon error: ${err.message}`);
  process.exit(1);
});
