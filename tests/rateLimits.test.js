require("./helpers/jest-shim"); // Jest-style API on node:test
const http = require("http");
const express = require("express");
const { startupReport } = require("../src/config/env");

// Uses the REAL middleware/rateLimits.js behind a stand-in for Caddy: every request
// reaches Node from the same address, carrying the visitor in X-Forwarded-For.
describe("Sign-in and sign-up limits behind a reverse proxy", () => {
  const limits = () => require("../src/middleware/rateLimits");
  const saved = {};
  const KEYS = ["RATE_LIMITS", "LOGIN_LOCKOUT"];
  // RATE_LIMITS=on lets the limits run inside a test; LOGIN_LOCKOUT=on is the lockout switch a
  // development/test server needs for the sign-in limiters (a live server always has it).
  beforeAll(() => { for (const k of KEYS) saved[k] = process.env[k]; process.env.RATE_LIMITS = "on"; process.env.LOGIN_LOCKOUT = "on"; });
  afterAll(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  // A fresh app (and fresh limiter memory) per scenario.
  async function withApp(trustProxy, fn) {
    delete require.cache[require.resolve("../src/middleware/rateLimits")];
    const l = limits();
    const app = express();
    app.use(express.json());
    if (trustProxy) app.set("trust proxy", trustProxy);
    app.post("/register", l.register, (req, res) => res.json({ ok: true }));
    app.post("/google", l.googleLogin, (req, res) => res.json({ ok: true }));
    app.post("/login", l.login, (req, res) => (req.body.correct ? res.json({ ok: true }) : res.status(400).json({ message: "Invalid email/phone or password" })));
    const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    const post = (path, ip, body = {}) => new Promise((resolve) => {
      const data = JSON.stringify(body);
      const req = http.request({ port: server.address().port, path, method: "POST", headers: { "X-Forwarded-For": ip, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } }, (res) => {
        let text = ""; res.on("data", (d) => { text += d; }); res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text || "{}") }));
      });
      req.end(data);
    });
    try { return await fn(post); } finally { await new Promise((r) => server.close(r)); }
  }

  test("with TRUST_PROXY unset everybody shares one budget (the production failure)", async () => {
    await withApp(null, async (post) => {
      const statuses = [];
      for (let i = 1; i <= 6; i += 1) statuses.push((await post("/register", `203.0.113.${i}`)).status); // six different people
      expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
      const blocked = await post("/register", "203.0.113.99");
      expect(blocked.body.message).toMatch(/Too many accounts created/);
    });
  });

  test("with TRUST_PROXY=1 each visitor has their own budget", async () => {
    await withApp(1, async (post) => {
      for (let i = 1; i <= 8; i += 1) expect((await post("/register", `203.0.113.${i}`)).status).toBe(200);
      // the same visitor is still limited after five sign-ups
      for (let i = 0; i < 4; i += 1) expect((await post("/register", "203.0.113.200")).status).toBe(200);
      const fifth = await post("/register", "203.0.113.200");
      expect(fifth.status).toBe(200);
      expect((await post("/register", "203.0.113.200")).status).toBe(429);
    });
  });

  test("a forged X-Forwarded-For prefix does not reset or share anybody's budget", async () => {
    await withApp(1, async (post) => {
      // Caddy writes the real address LAST; whatever the visitor put before it is ignored.
      for (let i = 1; i <= 5; i += 1) expect((await post("/register", `9.9.9.${i}, 203.0.113.50`)).status).toBe(200);
      expect((await post("/register", "8.8.8.8, 203.0.113.50")).status).toBe(429);
      expect((await post("/register", "8.8.8.8, 203.0.113.51")).status).toBe(200); // a different real visitor is unaffected
    });
  });

  test("correct sign-ins never use up the sign-in budget, wrong ones do", async () => {
    await withApp(1, async (post) => {
      for (let i = 0; i < 25; i += 1) expect((await post("/login", "198.51.100.7", { correct: true })).status).toBe(200);
      for (let i = 0; i < 10; i += 1) expect((await post("/login", "198.51.100.8", { correct: false })).status).toBe(400);
      const locked = await post("/login", "198.51.100.8", { correct: false });
      expect(locked.status).toBe(429);
      expect(locked.body.message).toMatch(/Too many sign-in attempts/);
      expect((await post("/login", "198.51.100.8", { correct: true })).status).toBe(429); // guessing stays locked out
      expect((await post("/login", "198.51.100.9", { correct: true })).status).toBe(200); // other people are fine
    });
  });

  test("Google sign-in (which can create an account) still counts every call", async () => {
    await withApp(1, async (post) => {
      for (let i = 0; i < 10; i += 1) expect((await post("/google", "198.51.100.20")).status).toBe(200);
      expect((await post("/google", "198.51.100.20")).status).toBe(429);
      expect((await post("/google", "198.51.100.21")).status).toBe(200);
    });
  });

  test("a live server without TRUST_PROXY is warned at startup", () => {
    const base = { NODE_ENV: "production" };
    expect(startupReport(base).warnings.some((w) => /TRUST_PROXY/.test(w))).toBe(true);
    expect(startupReport({ ...base, TRUST_PROXY: "1" }).warnings.some((w) => /TRUST_PROXY/.test(w))).toBe(false);
  });
});
