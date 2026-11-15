// RFC 6238 TOTP (HMAC-SHA1, 30s step) using only node:crypto.
import crypto from "crypto";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const STEP_SECONDS = 30;

/** Decode a base32 secret; tolerant of spaces, dashes, lowercase and '=' padding. */
export function base32Decode(input) {
  const clean = String(input ?? "").replace(/[\s\-=]/g, "").toUpperCase();
  if (!clean) throw new Error("TOTP secret is empty");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx === -1) throw new Error("TOTP secret is not valid base32");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** Generate a TOTP code. `timeMs` defaults to now; `digits` defaults to 6. */
export function totp(secret, timeMs = Date.now(), { digits = 6 } = {}) {
  const key = base32Decode(secret);
  const counter = BigInt(Math.floor(timeMs / 1000 / STEP_SECONDS));
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(counter);
  const h = crypto.createHmac("sha1", key).update(buf).digest();
  const offset = h[h.length - 1] & 0x0f;
  const bin =
    ((h[offset] & 0x7f) << 24) |
    (h[offset + 1] << 16) |
    (h[offset + 2] << 8) |
    h[offset + 3];
  return String(bin % 10 ** digits).padStart(digits, "0");
}

/** Whole seconds left (1..30) before the current code rolls over. */
export function secondsRemaining(timeMs = Date.now()) {
  return STEP_SECONDS - (Math.floor(timeMs / 1000) % STEP_SECONDS);
}
