// Shared test helpers: a session manager wired to mocks (no network, no browser).
import fs from "fs";
import os from "os";
import path from "path";
import { createSettings, applyEnv, createSessionManager } from "../src/session-manager.js";

export const ENV = {
  BREEZE_API_KEY: "key", BREEZE_API_SECRET: "sec",
  BREEZE_USER_ID: "u1", BREEZE_PASSWORD: "p1", BREEZE_TOTP_SECRET: "GEZDGNBVGY3TQOJQ",
  BREEZE_ACCOUNT_MATCH_PINS: "PINS",
};

export function setup({ env = ENV, autoLogin, checkToken, fetchIdentity, opts = {}, dir: sharedDir, now } = {}) {
  const dir = sharedDir || fs.mkdtempSync(path.join(os.tmpdir(), "sm-"));
  const envPath = path.join(dir, ".env");
  if (!fs.existsSync(envPath)) fs.writeFileSync(envPath, "BREEZE_SESSION_TOKEN=old-default\nBREEZE_SESSION_TOKEN_PINS=old-pins\n");
  const accounts = {}; const settings = createSettings();
  applyEnv(accounts, settings, { ...env, BREEZE_SESSION_TOKEN: "old-default", BREEZE_SESSION_TOKEN_PINS: "old-pins" });
  const t = { v: 1_000_000 };
  const changed = [];
  const logs = [];
  const mgr = createSessionManager({
    accounts, settings, envPath, statePath: path.join(dir, "state.json"),
    autoLogin: autoLogin || (async (o) => `tok-${o.account}`),
    checkToken: checkToken || (async () => "invalid"),
    fetchIdentity: fetchIdentity || (async () => null),
    now: now || (() => t.v), log: (m) => logs.push(m), onTokenChanged: (id) => changed.push(id),
    lockPollMs: 10, ...opts,
  });
  return { dir, envPath, accounts, settings, mgr, t, changed, logs };
}

/** ICICI simulator: `liveTokens` decides which tokens are valid. */
export function exclusiveWorld() {
  const w = { live: null, logins: [] };
  w.checkToken = async ({ token }) => (w.live === null ? "valid" : token === `tok-${w.live}` ? "valid" : "invalid");
  w.autoLogin = async (o) => { w.logins.push(o.account); w.live = o.account; return `tok-${o.account}`; };
  return w;
}

export function mockBreezeClass({ delayMs = 0 } = {}) {
  const instances = [];
  class MockBreeze {
    constructor({ appKey }) { this.appKey = appKey; this.calls = []; instances.push(this); }
    async generateSession(secret, token) { this.token = token; if (delayMs) await new Promise((r) => setTimeout(r, delayMs)); }
    async getFunds() { this.calls.push("getFunds"); return { Success: [{ token: this.token }], Status: 200, Error: null }; }
    async placeOrder(a) { this.calls.push("placeOrder"); return { Success: { order_id: "1", args: a }, Status: 200, Error: null }; }
  }
  return { MockBreeze, instances };
}
