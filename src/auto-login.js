// Headless ICICI Breeze login: userId + password + TOTP -> apisession token.
// Selectors follow the public ICICI login page (community-verified flow).
// SECURITY: never log the password, TOTP secret or OTP codes.

import fs from "fs";
import path from "path";
import { totp, secondsRemaining } from "./totp.js";
import { openBrowser, resolveBrowserWs } from "./browser-connect.js";

export class AutoLoginError extends Error {
  constructor(message, code = "AUTOLOGIN_FAILED") {
    super(message);
    this.name = "AutoLoginError";
    this.code = code;
  }
}

/** Bad user id / password / locked account: retrying will make things worse. */
export class LoginCredentialError extends AutoLoginError {
  constructor(message) {
    super(message, "LOGIN_CREDENTIALS");
    this.name = "LoginCredentialError";
  }
}

const SESSION_PARAMS = new Set(["apisession", "api_session"]);

/** Extract the session token from a URL (query or hash), case-insensitive key. */
export function extractSessionFromUrl(url) {
  try {
    const u = new URL(url);
    const sources = [u.searchParams, new URLSearchParams(u.hash.replace(/^#\/?\??/, ""))];
    for (const params of sources) {
      for (const [k, v] of params) {
        if (SESSION_PARAMS.has(k.toLowerCase()) && v) return v;
      }
    }
  } catch (_) { /* not a URL */ }
  return null;
}

const CRED_RE = /(invalid|incorrect|wrong|mismatch|not\s+valid).{0,40}(user|password|credential|login|id\b)|(user|password|credential).{0,40}(invalid|incorrect|wrong|not\s+valid)|locked|blocked|disabled|suspend|too many|exceed|inactive|deactivat|password.{0,20}expir|attempts?\b/i;
const OTP_RE = /otp|one.?time|totp|authenticator|expired|incorrect code|wrong code/i;

export function looksLikeCredentialError(text) { return CRED_RE.test(text || ""); }
export function looksLikeOtpError(text) { return OTP_RE.test(text || ""); }

// ── Page description (discover mode / account-selection detection) ──
// SECURITY: nothing typed by the user is ever read. Input values are never
// collected; password/OTP-looking fields are dropped entirely; only the URL
// path (never the query/hash, which can carry the session token) is kept.

const SECRET_FIELD_RE = /otp|pass(word)?|pwd|totp|mpin|\bpin\b|captcha/i;
const BUTTON_INPUT_TYPES = new Set(["button", "submit", "reset"]);
const CHOICE_INPUT_TYPES = new Set(["radio", "checkbox"]);

const clip = (v, n) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);

export function isSecretField(el) {
  if (!el) return false;
  const type = String(el.type || "").toLowerCase();
  if (type === "password") return true;
  if (el.tgNm && /otp/i.test(el.tgNm)) return true;
  if (/one-time-code/i.test(el.autocomplete || "")) return true;
  return el.tag === "input" && SECRET_FIELD_RE.test(`${el.id || ""} ${el.name || ""}`);
}

/**
 * Pure: turn a raw page snapshot into a sanitized, size-limited description.
 * Whitelists fields (so any stray `value` is dropped), blanks free-text input
 * contents, removes secret fields and trims text to 80 chars.
 */
export function sanitizeDescription(raw, { maxText = 80, maxElements = 300, maxOptions = 40 } = {}) {
  let urlPath = "";
  try { urlPath = new URL(raw?.url).pathname; } catch (_) { urlPath = ""; }
  const out = [];
  for (const el of raw?.elements || []) {
    if (out.length >= maxElements) break;
    if (!el || isSecretField(el)) continue;
    const tag = String(el.tag || "").toLowerCase();
    const type = String(el.type || "").toLowerCase();
    const item = { tag, id: clip(el.id, maxText), name: clip(el.name, maxText), type, role: clip(el.role, maxText) };
    if (tag === "select") {
      item.text = "";
      item.options = (Array.isArray(el.options) ? el.options : []).slice(0, maxOptions).map((o) => clip(o, maxText));
    } else if (tag === "input") {
      item.text = BUTTON_INPUT_TYPES.has(type) || CHOICE_INPUT_TYPES.has(type) ? clip(el.text, maxText) : "";
    } else if (tag === "textarea") {
      item.text = "";
    } else {
      item.text = clip(el.text, maxText);
    }
    out.push(item);
  }
  return { url_path: urlPath, title: clip(raw?.title, maxText), elements: out };
}

/** Pure: does a sanitized description look like an account-selection screen? */
export function looksLikeAccountSelection(desc) {
  const els = desc?.elements || [];
  if (els.some((e) => e.tag === "select" && (e.options || []).length >= 2)) return true;
  if (els.some((e) => e.tag === "input" && e.type === "radio")) return true;
  if (els.some((e) => /^(radio|option|listbox|radiogroup)$/i.test(e.role))) return true;
  const acct = els.filter((e) => /^(li|tr|a|button|label|div)$/.test(e.tag) && /\b(account|a\/c|client)\b/i.test(e.text));
  return acct.length >= 2;
}

const isPinsText = (t) => /\bPINS\b/i.test(t) && !/non[\s-]?pins/i.test(t);
const isNonPinsText = (t) => /non[\s-]?pins/i.test(t);

/**
 * Pure: heuristically choose the account to click on a selection screen when no
 * BREEZE_ACCOUNT_MATCH is configured. pins -> the one candidate matching PINS (not
 * NON-PINS); default -> the one NON-PINS candidate, else the only non-PINS candidate.
 * Returns the candidate text, or null unless EXACTLY one candidate qualifies.
 */
export function pickAccountCandidate(desc, account) {
  const els = desc?.elements || [];
  const cands = [];
  const add = (text, tag) => { const t = clip(text, 80); if (t) cands.push({ text: t, tag }); };
  for (const e of els) {
    if (e.tag === "select" && (e.options || []).length >= 2) {
      for (const o of e.options) if (!/^[-\s]*(select|choose|please)/i.test(o)) add(o, "option");
    } else if ((e.tag === "input" && e.type === "radio") || /^(radio|option)$/i.test(e.role)) add(e.text, "radio");
    else if (/^(li|tr|a|button|label)$/.test(e.tag) && (/\bPINS\b/i.test(e.text) || /\b(account|a\/c|client)\b/i.test(e.text))) add(e.text, e.tag);
  }
  // Drop li/tr wrappers whose text merely contains a more specific candidate.
  const leaves = cands.filter((c) => !(/^(li|tr)$/.test(c.tag) && cands.some((d) => d !== c && !/^(li|tr)$/.test(d.tag) && c.text.toLowerCase().includes(d.text.toLowerCase()))));
  const uniq = [...new Map(leaves.map((c) => [c.text.toLowerCase(), c])).values()];
  let q = account === "pins" ? uniq.filter((c) => isPinsText(c.text)) : uniq.filter((c) => isNonPinsText(c.text));
  if (account !== "pins" && q.length === 0) q = uniq.filter((c) => !/\bPINS\b/i.test(c.text));
  return q.length === 1 ? q[0].text : null;
}

/** Collect + sanitize the current page (never reads input values). */
export async function collectPageDescription(page) {
  const raw = await page.evaluate(() => {
    const vis = (el) => {
      const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none";
    };
    const out = [];
    for (const el of document.querySelectorAll("a,button,input,select,textarea,label,[role],[onclick],[tabindex],li,tr")) {
      if (out.length >= 400) break;
      if (!vis(el)) continue;
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute("type") || "").toLowerCase();
      const e = {
        tag, type, id: el.id || "", name: el.getAttribute("name") || "", role: el.getAttribute("role") || "",
        tgNm: el.getAttribute("tg-nm") || "", autocomplete: el.getAttribute("autocomplete") || "",
      };
      if (tag === "select") e.options = Array.from(el.options).slice(0, 50).map((o) => o.text || o.label || "");
      else if (tag === "input") {
        if (["button", "submit", "reset"].includes(type)) e.text = el.value || "";
        else if (["radio", "checkbox"].includes(type)) { const l = el.labels && el.labels[0]; e.text = l ? l.innerText : (el.parentElement ? el.parentElement.innerText : ""); }
      } else if (tag !== "textarea") e.text = el.innerText || "";
      out.push(e);
    }
    return { url: location.href, title: document.title, elements: out };
  });
  return sanitizeDescription(raw);
}

/** Write the discover report to <dir>/discover-<account>-<ts>.json (0600). */
export function writeDiscoverFile(dir, account, desc, now = new Date()) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `discover-${account}-${now.toISOString().replace(/[:.]/g, "-")}.json`);
  const body = {
    generated_at: now.toISOString(), account,
    note: "Sanitized post-OTP page description: input values blanked, password/OTP fields omitted, URL query omitted. Use the visible text of the account you want as BREEZE_ACCOUNT_MATCH[_PINS].",
    ...desc,
  };
  fs.writeFileSync(file, JSON.stringify(body, null, 2), { mode: 0o600 });
  return file;
}

export function maskUserId(id) {
  const s = String(id ?? "");
  return s.length <= 3 ? "***" : `***${s.slice(-3)}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ERR_SEL = ".text-danger:visible, #errmsg:visible, .error:visible";
const OTP_SEL = "input[tg-nm=otp]";

async function visibleErrorText(page) {
  try {
    const texts = await page.locator(ERR_SEL).allInnerTexts();
    return texts.map((t) => t.trim()).filter(Boolean).join(" | ").slice(0, 300);
  } catch (_) { return ""; }
}

async function saveDebug(page, debugDir, account, log) {
  if (!debugDir || !page) return;
  try {
    fs.mkdirSync(debugDir, { recursive: true });
    // Blank every input so typed password / OTP never reach the artifacts.
    await page.evaluate(() => document.querySelectorAll("input").forEach((i) => { i.value = ""; i.removeAttribute("value"); })).catch(() => {});
    const base = path.join(debugDir, `autologin-${account}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
    await page.screenshot({ path: `${base}.png`, fullPage: true }).catch(() => {});
    fs.writeFileSync(`${base}.html`, await page.content(), { mode: 0o600 });
    log(`debug artifacts saved: ${base}.(png|html)`);
  } catch (e) { log(`could not save debug artifacts: ${e.message}`); }
}

// Best-effort: pick the account whose text contains `accountMatch`, then continue.
async function selectAccount(page, accountMatch, log) {
  const re = new RegExp(escapeRe(accountMatch).replace(/\s+/g, "\\s+"), "i");
  const cands = page.locator("label, button, a, option, [role=radio], [role=button], input[type=button], input[type=submit], li").filter({ hasText: re });
  const n = Math.min(await cands.count().catch(() => 0), 25);
  for (let i = 0; i < n; i++) {
    const el = cands.nth(i);
    const tag = await el.evaluate((e) => e.tagName.toLowerCase()).catch(() => "");
    try {
      if (tag === "option") {
        await el.evaluate((e) => { const s = e.closest("select"); if (s) { s.value = e.value; s.dispatchEvent(new Event("change", { bubbles: true })); } });
      } else if (await el.isVisible()) {
        await el.click({ timeout: 3000 });
      } else continue;
      log(`account selection: clicked <${tag}> matching configured account text`);
      await sleep(500);
      const cont = page.locator("button:visible, input[type=submit]:visible, input[type=button]:visible, #btnSubmit:visible").filter({ hasText: /submit|continue|proceed|next|confirm|login|ok/i });
      if (await cont.count().catch(() => 0)) {
        await cont.first().click({ timeout: 3000 }).catch(() => {});
        log("account selection: clicked continue/submit");
      } else if (tag !== "button" && tag !== "a") {
        const any = page.locator("#btnSubmit:visible, input[type=submit]:visible, button[type=submit]:visible");
        if (await any.count().catch(() => 0)) await any.first().click({ timeout: 3000 }).catch(() => {});
      }
      return true;
    } catch (e) { log(`account selection: candidate ${i} failed (${e.message.split("\n")[0]})`); }
  }
  return false;
}

export async function autoLogin({
  apiKey, userId, password, totpSecret, accountMatch,
  headless = true, timeoutMs = 90000, debugDir, account = "default", discover = false,
  log = (m) => console.error(`[autologin:${account}] ${m}`),
  pw: injectedPw, env = process.env, browserOpts = {},
}) {
  if (!apiKey || !userId || !password || !totpSecret) {
    throw new AutoLoginError("auto-login needs apiKey, userId, password and totpSecret", "NOT_CONFIGURED");
  }
  let pw = injectedPw;
  if (!pw) try { pw = await import("playwright"); }
  catch (_) { throw new AutoLoginError("playwright is not installed. Run `npm install playwright && npx playwright install chromium`.", "PLAYWRIGHT_MISSING"); }

  let browser, context, page, timer, finished = false;
  let captured = null;
  const capture = (url) => { if (!captured) { const t = extractSessionFromUrl(url); if (t) { captured = t; log("session token captured"); } } };

  const run = async () => {
    const ns = String(process.env.BREEZE_CHROMIUM_NO_SANDBOX ?? "").trim().toLowerCase();
    const launchOpts = { headless, args: ["--disable-dev-shm-usage"] };
    if (/^(1|true|yes|on)$/.test(ns)) { launchOpts.chromiumSandbox = false; launchOpts.args.push("--no-sandbox"); }
    else if (/^(0|false|no|off)$/.test(ns)) launchOpts.chromiumSandbox = true;
    ({ browser } = await openBrowser({
      pw, ws: headless ? resolveBrowserWs(env) : null, launchOpts, log, makeError: (m, c) => new AutoLoginError(m, c), ...browserOpts,
    }));
    // Fresh context per login: isolates cookies/sessions on a shared browser.
    context = await browser.newContext();
    page = await context.newPage();
    page.setDefaultTimeout(15000);

    // Never let the redirect reach the real auth daemon on localhost:9080
    // (it would write the token into the wrong .env key).
    await context.route(
      (url) => {
        try {
          const u = new URL(url);
          if (/^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname)) return true;
          if (extractSessionFromUrl(url)) return true;
          return /\/callback/i.test(u.pathname) && !/icicidirect\.com$/i.test(u.hostname);
        } catch (_) { return false; }
      },
      (route) => {
        capture(route.request().url());
        route.fulfill({ status: 200, contentType: "text/html", body: "<html><body>login captured</body></html>" }).catch(() => {});
      },
    );
    page.on("request", (r) => capture(r.url()));
    page.on("framenavigated", (f) => capture(f.url()));

    log(`opening login page (user ${maskUserId(userId)})`);
    await page.goto(`https://api.icicidirect.com/apiuser/login?api_key=${encodeURIComponent(apiKey)}`, { waitUntil: "networkidle", timeout: 30000 });
    if (!(await page.locator("#txtuid").count())) throw new AutoLoginError("login page structure changed (#txtuid not found)", "PAGE_CHANGED");

    await page.fill("#txtuid", userId);
    await page.fill("#txtPass", password);
    await page.check("#chkssTnc").catch(() => log("terms checkbox not found/checkable"));
    await page.click("#btnSubmit");
    log("credentials submitted");

    try { await page.waitForSelector(OTP_SEL, { state: "visible", timeout: 15000 }); }
    catch (_) {
      capture(page.url());
      if (captured) return captured;
      const text = await visibleErrorText(page);
      if (looksLikeCredentialError(text)) throw new LoginCredentialError(`ICICI rejected credentials: ${text}`);
      throw new AutoLoginError(`OTP field did not appear${text ? `: ${text}` : ""}`, "OTP_FIELD_MISSING");
    }

    let selectionDone = false, discoverWritten = false;
    const DISCOVER_WAIT_MS = 10000;
    const discoverAndThrow = async () => {
      const desc = await collectPageDescription(page);
      const file = writeDiscoverFile(debugDir || path.resolve("logs"), account, desc);
      log(`discover report written: ${file}`);
      throw Object.assign(new AutoLoginError(`discover: no token after OTP; page description saved to ${file}`, "DISCOVERED"), { discoverPath: file });
    };
    for (let attempt = 0; attempt < 2 && !captured; attempt++) {
      if (secondsRemaining() < 5) { log("waiting for next TOTP window"); await sleep((secondsRemaining() + 1) * 1000); }
      const code = totp(totpSecret);
      const inputs = page.locator(OTP_SEL);
      const count = await inputs.count();
      if (count >= 6) for (let i = 0; i < 6; i++) await inputs.nth(i).fill(code[i]);
      else await inputs.first().fill(code);
      try { await page.evaluate("submitotp()"); }
      catch (_) { await page.click("#btnOTP, button[type=submit]").catch(() => {}); }
      log(`OTP submitted (attempt ${attempt + 1})`);

      // Wait for: token capture | OTP error | account-selection screen.
      const submittedAt = Date.now();
      const until = submittedAt + 25000;
      let otpRejected = false, lastProbe = 0;
      while (Date.now() < until && !captured) {
        capture(page.url());
        if (captured) break;
        const otpVisible = await page.locator(OTP_SEL).first().isVisible().catch(() => false);
        const err = await visibleErrorText(page);
        if (err && looksLikeOtpError(err) && otpVisible) { otpRejected = true; log(`OTP rejected: ${err}`); break; }
        if (err && looksLikeCredentialError(err) && !otpVisible) throw new LoginCredentialError(`ICICI rejected login: ${err}`);
        const elapsed = Date.now() - submittedAt;
        if (discover) {
          if (!otpVisible && !err && elapsed >= DISCOVER_WAIT_MS) await discoverAndThrow();
        } else {
          if (accountMatch && !selectionDone && !otpVisible) {
            selectionDone = await selectAccount(page, accountMatch, log);
            if (!selectionDone) log("account selection: no clickable element matched yet");
          }
          // Selection screen: always record a sanitized report once; auto-pick when unambiguous.
          const needProbe = !otpVisible && !err && !selectionDone && elapsed >= (accountMatch ? 12000 : 6000) && Date.now() - lastProbe > 3000;
          if (needProbe) {
            lastProbe = Date.now();
            const desc = await collectPageDescription(page).catch(() => null);
            if (desc && looksLikeAccountSelection(desc)) {
              let file = null;
              if (!discoverWritten) {
                discoverWritten = true;
                try { file = writeDiscoverFile(debugDir || path.resolve("logs"), account, desc); log(`account-selection screen seen; report written: ${file}`); } catch (_) {}
              }
              if (!accountMatch) {
                const pick = pickAccountCandidate(desc, account);
                if (pick) {
                  log(`account selection: auto-picking the single ${account === "pins" ? "PINS" : "NON-PINS"} candidate`);
                  selectionDone = await selectAccount(page, pick, log);
                  if (selectionDone) { await sleep(500); continue; }
                }
              }
              const sfx = account === "pins" ? "_PINS" : "";
              throw new AutoLoginError(
                `ICICI is showing an account-selection screen and ${accountMatch ? `BREEZE_ACCOUNT_MATCH${sfx} ("${accountMatch}") did not match anything` : "no single account could be chosen automatically"}. See the report in logs/discover-${account}-*.json (or run \`npm run login -- --account ${account} --headed --discover\`) and set BREEZE_ACCOUNT_MATCH${sfx} to the text of the right account.`,
                "ACCOUNT_SELECTION_REQUIRED");
            }
          }
        }
        await sleep(500);
      }
      if (captured || !otpRejected) break;
      if (attempt === 0) { log("retrying OTP once in next window"); await sleep((secondsRemaining() + 1) * 1000); }
    }
    if (!captured && discover) await discoverAndThrow();
    if (!captured) {
      const text = await visibleErrorText(page);
      throw new AutoLoginError(`no session token captured after OTP${text ? `: ${text}` : ""} (url path: ${(() => { try { return new URL(page.url()).pathname; } catch (_) { return "?"; } })()})`, "NO_SESSION");
    }
    return captured;
  };

  try {
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new AutoLoginError(`auto-login timed out after ${timeoutMs}ms`, "TIMEOUT")), timeoutMs); });
    const token = await Promise.race([run(), timeout]);
    finished = true;
    return token;
  } catch (e) {
    if (!finished) await saveDebug(page, debugDir, account, log);
    throw e;
  } finally {
    clearTimeout(timer);
    // Close the CONTEXT first; browser.close() on a connected browser only
    // drops the connection (the shared server keeps running).
    try { await context?.close(); } catch (_) {}
    try { await browser?.close(); } catch (_) {}
  }
}
