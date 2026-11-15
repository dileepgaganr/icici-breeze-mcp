import test from "node:test";
import assert from "node:assert/strict";
import { totp, secondsRemaining, base32Decode } from "../src/totp.js";

const SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"; // base32("12345678901234567890")

test("base32 decodes RFC secret", () => {
  assert.equal(base32Decode(SECRET).toString("ascii"), "12345678901234567890");
});

test("RFC 6238 SHA1 vectors (8 digits)", () => {
  const v = [[59, "94287082"], [1111111109, "07081804"], [1111111111, "14050471"],
    [1234567890, "89005924"], [2000000000, "69279037"], [20000000000, "65353130"]];
  for (const [t, code] of v) assert.equal(totp(SECRET, t * 1000, { digits: 8 }), code);
});

test("6-digit codes are the last 6 digits", () => {
  const v = [[59, "287082"], [1111111109, "081804"], [1111111111, "050471"], [1234567890, "005924"], [2000000000, "279037"], [20000000000, "353130"]];
  for (const [t, code] of v) assert.equal(totp(SECRET, t * 1000), code);
});

test("secret tolerant of spaces, lowercase, padding", () => {
  const messy = "gezd gnbv gy3t qojq-gezd gnbv gy3t qojq====";
  assert.equal(totp(messy, 59000), "287082");
});

test("invalid secret throws", () => {
  assert.throws(() => totp("not*base32!", 0));
  assert.throws(() => totp("", 0));
});

test("secondsRemaining", () => {
  assert.equal(secondsRemaining(0), 30);
  assert.equal(secondsRemaining(29_999), 1);
  assert.equal(secondsRemaining(30_000), 30);
  assert.equal(secondsRemaining(59_000), 1);
});
