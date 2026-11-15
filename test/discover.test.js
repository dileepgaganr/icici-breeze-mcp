import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import {
  sanitizeDescription, looksLikeAccountSelection, pickAccountCandidate, writeDiscoverFile, collectPageDescription, isSecretField,
} from "../src/auto-login.js";
import { applyEnv, createSettings } from "../src/session-manager.js";

const raw = {
  url: "https://api.icicidirect.com/apiuser/account?apisession=SUPERSECRETTOKEN#x=1",
  title: "Select Account",
  elements: [
    { tag: "input", type: "password", id: "txtPass", name: "pwd", value: "hunter2", text: "hunter2" },
    { tag: "input", type: "text", id: "otp1", name: "otp", tgNm: "otp", text: "123456" },
    { tag: "input", type: "text", id: "uid", name: "user", value: "MYUSERID", text: "MYUSERID" },
    { tag: "input", type: "radio", id: "r1", name: "acct", value: "ACCT-9999", text: "NON-PINS  Demat 12345" },
    { tag: "input", type: "submit", id: "go", value: "Continue", text: "Continue" },
    { tag: "select", id: "acc", name: "acc", options: ["-- Select --", "PINS 777", "NON-PINS 123"] },
    { tag: "a", id: "x", text: "A".repeat(200), href: "javascript:evil()" },
  ],
};

test("sanitizeDescription: path only, secrets dropped, values blanked, text trimmed to 80", () => {
  const d = sanitizeDescription(raw);
  const json = JSON.stringify(d);
  assert.equal(d.url_path, "/apiuser/account");
  assert.doesNotMatch(json, /SUPERSECRETTOKEN|hunter2|123456|MYUSERID|ACCT-9999|evil/);
  assert.ok(!d.elements.some((e) => e.type === "password" || e.id === "otp1" || e.id === "txtPass"));
  const uid = d.elements.find((e) => e.id === "uid");
  assert.equal(uid.text, "");                       // free-text input value blanked
  assert.equal(d.elements.find((e) => e.id === "go").text, "Continue"); // button caption kept
  assert.equal(d.elements.find((e) => e.id === "r1").text, "NON-PINS Demat 12345");
  assert.equal(d.elements.find((e) => e.id === "x").text.length, 80);
  assert.deepEqual(d.elements.find((e) => e.tag === "select").options, ["-- Select --", "PINS 777", "NON-PINS 123"]);
  for (const e of d.elements) assert.deepEqual(Object.keys(e).filter((k) => !["tag", "id", "name", "type", "role", "text", "options"].includes(k)), []);
  assert.equal(isSecretField({ tag: "input", id: "x", name: "y", autocomplete: "one-time-code" }), true);
});

test("looksLikeAccountSelection", () => {
  assert.equal(looksLikeAccountSelection(sanitizeDescription(raw)), true);
  assert.equal(looksLikeAccountSelection({ elements: [{ tag: "button", text: "Login" }] }), false);
  assert.equal(looksLikeAccountSelection({ elements: [{ tag: "li", text: "Account A" }, { tag: "li", text: "Account B" }] }), true);
});

const sel = (...texts) => ({ elements: texts.map((t) => ({ tag: "li", type: "", id: "", name: "", role: "", text: t })) });
const opts = (...o) => ({ elements: [{ tag: "select", options: ["-- Select --", ...o], text: "" }] });

test("pickAccountCandidate: pins -> the single PINS (not NON-PINS); default -> NON-PINS or the only non-PINS", () => {
  assert.equal(pickAccountCandidate(opts("PINS 777", "NON-PINS 123"), "pins"), "PINS 777");
  assert.equal(pickAccountCandidate(opts("PINS 777", "NON-PINS 123"), "default"), "NON-PINS 123");
  assert.equal(pickAccountCandidate(opts("PINS 777", "Client 123"), "default"), "Client 123"); // only non-PINS
  assert.equal(pickAccountCandidate(opts("PINS 777", "NON PINS 123"), "default"), "NON PINS 123");
  // ambiguous => null
  assert.equal(pickAccountCandidate(opts("PINS 777", "PINS 888", "NON-PINS 1"), "pins"), null);
  assert.equal(pickAccountCandidate(opts("NON-PINS 1", "NON-PINS 2"), "default"), null);
  assert.equal(pickAccountCandidate(opts("Client A", "Client B"), "default"), null);
  assert.equal(pickAccountCandidate(opts("Client A", "Client B"), "pins"), null);
  // li wrapper containing its own link counts once; "PINS" vs "PINS 2" stays ambiguous
  assert.equal(pickAccountCandidate({ elements: [{ tag: "li", text: "PINS 777 account" }, { tag: "a", text: "PINS 777" }, { tag: "a", text: "NON-PINS 1" }] }, "pins"), "PINS 777");
  assert.equal(pickAccountCandidate({ elements: [{ tag: "a", text: "PINS" }, { tag: "a", text: "PINS 2" }] }, "pins"), null);
});

test("writeDiscoverFile writes sanitized JSON (0600) named discover-<account>-<ts>.json", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "disc-"));
  const f = writeDiscoverFile(dir, "pins", sanitizeDescription(raw), new Date("2026-01-02T03:04:05.678Z"));
  assert.equal(path.basename(f), "discover-pins-2026-01-02T03-04-05-678Z.json");
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  const j = JSON.parse(fs.readFileSync(f, "utf-8"));
  assert.equal(j.account, "pins"); assert.equal(j.url_path, "/apiuser/account");
  assert.doesNotMatch(fs.readFileSync(f, "utf-8"), /SUPERSECRETTOKEN|hunter2/);
});

test("collectPageDescription sanitizes whatever the page returns", async () => {
  const page = { evaluate: async () => raw };
  const d = await collectPageDescription(page);
  assert.doesNotMatch(JSON.stringify(d), /hunter2|SUPERSECRETTOKEN/);
});

test("BREEZE_ACCOUNT_MATCH (default) is read like the PINS one", () => {
  const accounts = {}; applyEnv(accounts, createSettings(), { BREEZE_API_KEY: "k", BREEZE_ACCOUNT_MATCH: "NON-PINS", BREEZE_ACCOUNT_MATCH_PINS: "PINS 7" });
  assert.equal(accounts.default.creds.accountMatch, "NON-PINS");
  assert.equal(accounts.pins.creds.accountMatch, "PINS 7");
});
