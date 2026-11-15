import test from "node:test";
import assert from "node:assert/strict";
import { extractSessionFromUrl, looksLikeCredentialError, looksLikeOtpError, maskUserId, LoginCredentialError, AutoLoginError } from "../src/auto-login.js";

test("extractSessionFromUrl is case-insensitive over param names", () => {
  assert.equal(extractSessionFromUrl("http://localhost:9080/callback?apisession=123"), "123");
  assert.equal(extractSessionFromUrl("http://localhost:9080/callback?API_Session=456&x=1"), "456");
  assert.equal(extractSessionFromUrl("http://x/cb?api_session=789"), "789");
  assert.equal(extractSessionFromUrl("http://x/cb?other=1"), null);
  assert.equal(extractSessionFromUrl("not a url"), null);
});

test("error classification", () => {
  assert.ok(looksLikeCredentialError("Invalid User ID or Password"));
  assert.ok(looksLikeCredentialError("Your account is locked"));
  assert.ok(!looksLikeCredentialError("Something odd happened"));
  assert.ok(looksLikeOtpError("Invalid OTP"));
});

test("maskUserId keeps last 3 only; typed errors", () => {
  assert.equal(maskUserId("ABCDEF123"), "***123");
  assert.equal(maskUserId("ab"), "***");
  assert.ok(new LoginCredentialError("x") instanceof AutoLoginError);
});

// ── shared browser connect / fallback / close ──
import { autoLogin } from "../src/auto-login.js";
import { resolveBrowserWs, readTokenFromFile, maskWs, scrubMessage, openBrowser } from "../src/browser-connect.js";
import os from "os";
import fs from "fs";
import path from "path";

const TOKEN = "a".repeat(32);
const WS = `ws://shared-browser:3000/${TOKEN}`;
const mk = (m, c) => new AutoLoginError(m, c);

function fakePw({ connectFails = 0, launchFails = false } = {}) {
  const calls = [];
  let n = 0;
  const context = { closed: false, async newPage() { calls.push("newPage"); throw new Error("stop here"); }, async close() { calls.push("context.close"); } };
  const browser = { async newContext() { calls.push("newContext"); return context; }, async close() { calls.push("browser.close"); } };
  return {
    calls,
    chromium: {
      async connect(ws, opts) { calls.push(`connect:${opts.timeout}`); if (n++ < connectFails) throw new Error(`ECONNREFUSED ${ws}`); return browser; },
      async launch() { calls.push("launch"); if (launchFails) throw new Error("no chromium"); return browser; },
    },
  };
}
const CREDS = { apiKey: "k", userId: "u", password: "p", totpSecret: "s", log: () => {} };

test("resolveBrowserWs: explicit env wins, then SHARED_BROWSER_WS, then host+token file", () => {
  assert.equal(resolveBrowserWs({ BREEZE_BROWSER_WS: "ws://a/b", SHARED_BROWSER_WS: "ws://c/d" }), "ws://a/b");
  assert.equal(resolveBrowserWs({ SHARED_BROWSER_WS: "ws://c/d" }), "ws://c/d");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sb-"));
  const f = path.join(dir, ".env");
  fs.writeFileSync(f, `# c\nFOO=1\nBROWSER_TOKEN="${TOKEN}"\n`);
  assert.equal(readTokenFromFile(f), TOKEN);
  assert.equal(resolveBrowserWs({ SHARED_BROWSER_TOKEN_FILE: f, SHARED_BROWSER_HOST: "shared-browser:3000" }), WS);
  assert.equal(resolveBrowserWs({ SHARED_BROWSER_TOKEN_FILE: f }), `ws://127.0.0.1:3000/${TOKEN}`);
  assert.equal(resolveBrowserWs({ SHARED_BROWSER_TOKEN_FILE: path.join(dir, "missing") }), null);
  fs.rmSync(dir, { recursive: true });
});

test("ws token is masked", () => {
  assert.equal(maskWs(WS), "ws://shared-browser:3000/***");
  assert.ok(!scrubMessage(`failed ${WS} and ${TOKEN}`, WS).includes(TOKEN));
  assert.ok(!maskWs("garbage").includes("garbage"));
});

test("openBrowser connects when ws set, retries, and falls back to launch", async () => {
  const pw1 = fakePw({ connectFails: 2 });
  const r1 = await openBrowser({ pw: pw1, ws: WS, makeError: mk, connectRetryMs: 1000, retryDelayMs: 1 });
  assert.equal(r1.remote, true);
  assert.deepEqual(pw1.calls, ["connect:15000", "connect:15000", "connect:15000"]);

  const pw2 = fakePw({ connectFails: 99 });
  const msgs = [];
  const r2 = await openBrowser({ pw: pw2, ws: WS, makeError: mk, connectRetryMs: 0, retryDelayMs: 1, log: (m) => msgs.push(m) });
  assert.equal(r2.remote, false);
  assert.ok(pw2.calls.includes("launch"));
  assert.ok(!msgs.join("\n").includes(TOKEN));
});

test("openBrowser: BROWSER_UNAVAILABLE when connect and launch both fail (no token leak)", async () => {
  const pw = fakePw({ connectFails: 99, launchFails: true });
  await assert.rejects(openBrowser({ pw, ws: WS, makeError: mk, connectRetryMs: 0, retryDelayMs: 1 }),
    (e) => e.code === "BROWSER_UNAVAILABLE" && !e.message.includes(TOKEN));
  const pw2 = fakePw({ launchFails: true });
  await assert.rejects(openBrowser({ pw: pw2, ws: null, makeError: mk }), (e) => e.code === "BROWSER_MISSING");
});

test("autoLogin uses connect when ws env set; closes context then browser", async () => {
  const pw = fakePw();
  await assert.rejects(autoLogin({ ...CREDS, pw, env: { BREEZE_BROWSER_WS: WS }, browserOpts: { connectRetryMs: 0 } }), /stop here/);
  assert.deepEqual(pw.calls, ["connect:15000", "newContext", "newPage", "context.close", "browser.close"]);
});

test("autoLogin launches locally without ws, and --headed never uses the shared browser", async () => {
  const pw = fakePw();
  const env = { SHARED_BROWSER_WS: WS };
  await assert.rejects(autoLogin({ ...CREDS, pw, env: { SHARED_BROWSER_TOKEN_FILE: "/nonexistent/x.env" }, browserOpts: { connectRetryMs: 0 } }), /stop here/);
  assert.deepEqual(pw.calls, ["launch", "newContext", "newPage", "context.close", "browser.close"]);
  const pw2 = fakePw();
  await assert.rejects(autoLogin({ ...CREDS, pw: pw2, env, headless: false }), /stop here/);
  assert.equal(pw2.calls[0], "launch");
});
