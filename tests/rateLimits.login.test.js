// The sign-in lockout (limits.login) against a stand-in login route: skipped on
// a development server, always on for a live one.
const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const request = require("supertest");

const KEYS = ["NODE_ENV", "LOGIN_LOCKOUT", "RATE_LIMITS"];

/** A fresh limiter per test, so hit counts never leak between scenarios. */
function app() {
  delete require.cache[require.resolve("../src/middleware/rateLimits")];
  const limits = require("../src/middleware/rateLimits");
  const a = express();
  a.use(express.json());
  a.post("/login", limits.login, (req, res) =>
    req.body.password === "right" ? res.json({ ok: true }) : res.status(401).json({ message: "Wrong email or password." }));
  return a;
}
const attempt = (a, password) => request(a).post("/login").send({ password });

describe("sign-in lockout", () => {
  const original = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  beforeEach(() => { delete process.env.LOGIN_LOCKOUT; delete process.env.RATE_LIMITS; });
  afterEach(() => {
    for (const [k, v] of Object.entries(original)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  it("development: wrong passwords are still refused, never locked out, and the right one works at once", async () => {
    process.env.NODE_ENV = "development";
    const a = app();
    for (let i = 0; i < 25; i++) {
      const res = await attempt(a, "wrong");
      assert.equal(res.status, 401, `attempt ${i + 1}`);
      assert.equal(res.headers["retry-after"], undefined);
    }
    assert.equal((await attempt(a, "right")).status, 200);
  });

  it("development with LOGIN_LOCKOUT=on: the lockout is back", async () => {
    process.env.NODE_ENV = "development";
    process.env.LOGIN_LOCKOUT = "on";
    const a = app();
    for (let i = 0; i < 10; i++) assert.equal((await attempt(a, "wrong")).status, 401);
    assert.equal((await attempt(a, "right")).status, 429);
  });

  for (const NODE_ENV of ["production", undefined]) {
    it(`live (NODE_ENV=${NODE_ENV}): 10 wrong passwords lock sign-in for 15 minutes, even with LOGIN_LOCKOUT=off`, async () => {
      if (NODE_ENV === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = NODE_ENV;
      process.env.LOGIN_LOCKOUT = "off";
      process.env.RATE_LIMITS = "off";
      const a = app();
      for (let i = 0; i < 10; i++) assert.equal((await attempt(a, "wrong")).status, 401);
      const locked = await attempt(a, "right");
      assert.equal(locked.status, 429);
      assert.match(locked.body.message, /Wait 15 minutes/);
      assert.ok(Number(locked.headers["retry-after"]) > 14 * 60);
    });
  }
});
