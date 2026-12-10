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
    app.post("/register", l.registerByRole, (req, res) => res.json({ ok: true }));
    app.post("/rider-register", l.registerNetwork, (req, res) => res.json({ ok: true }));
    app.post("/google", l.googleLogin, (req, res) => res.json({ ok: true }));
    app.post("/login", l.login, (req, res) => (req.body.correct ? res.json({ ok: true }) : res.status(400).json({ message: "Invalid email/phone or password" })));
    const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
    const post = (path, ip, body = {}, extraHeaders = {}) => new Promise((resolve) => {
      const data = JSON.stringify(body);
      const req = http.request({ port: server.address().port, path, method: "POST", headers: { ...extraHeaders, "X-Forwarded-For": ip, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } }, (res) => {
        let text = ""; res.on("data", (d) => { text += d; }); res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(text || "{}") }));
      });
      req.end(data);
    });
    try { return await fn(post); } finally { await new Promise((r) => server.close(r)); }
  }

  test("with TRUST_PROXY unset everybody shares one budget (the production failure)", async () => {
    await withApp(null, async (post) => {
      const statuses = [];
      for (let i = 1; i <= 151; i += 1) statuses.push((await post("/register", `203.0.113.${(i % 250) + 1}`, { role: "buyer" })).status); // 151 different people
      expect(statuses.slice(0, 150).every((x) => x === 200)).toBe(true);
      expect(statuses[150]).toBe(429);
      const blocked = await post("/register", "203.0.113.99", { role: "buyer" });
      expect(blocked.body.message).toMatch(/Too many accounts created/);
    });
  });

  test("with TRUST_PROXY=1 each visitor has their own budget", async () => {
    await withApp(1, async (post) => {
      for (let i = 1; i <= 160; i += 1) expect((await post("/register", `203.0.113.${(i % 250) + 1}`, { role: "buyer" })).status).toBe(200); // many visitors, one each
      // the same visitor is still limited after 150 sign-ups
      for (let i = 0; i < 150; i += 1) expect((await post("/register", "198.51.100.200", { role: "buyer" })).status).toBe(200);
      expect((await post("/register", "198.51.100.200", { role: "buyer" })).status).toBe(429);
    });
  });

  test("a forged X-Forwarded-For prefix does not reset or share anybody's budget", async () => {
    await withApp(1, async (post) => {
      // Caddy writes the real address LAST; whatever the visitor put before it is ignored.
      for (let i = 1; i <= 150; i += 1) expect((await post("/register", `9.9.${i % 250}.${i % 200}, 203.0.113.50`, { role: "buyer" })).status).toBe(200);
      expect((await post("/register", "8.8.8.8, 203.0.113.50", { role: "buyer" })).status).toBe(429);
      expect((await post("/register", "8.8.8.8, 203.0.113.51", { role: "buyer" })).status).toBe(200); // a different real visitor is unaffected
    });
  });

  describe("sign-ups: one shared allowance of 150 an hour per public IP address", () => {
    const IP = "203.0.113.150";
    const KINDS = { buyer: { role: "buyer" }, affiliate: { role: "affiliate" }, vendor: { role: "vendor" }, supplier: { role: "supplier" } };
    const sign = (post, kind, ip = IP, headers = {}, n = 0) => (kind === "rider"
      ? post("/rider-register", ip, { phone: `07880${n}` }, headers)
      : post("/register", ip, { ...KINDS[kind], phone: `07880${n}` }, headers));
    const times = async (count, fn) => { const out = []; for (let n = 0; n < count; n += 1) out.push((await fn(n)).status); return out; };
    const all = (statuses, code) => statuses.every((s) => s === code);

    test("100 different buyers can register from one shared address within an hour", async () => {
      await withApp(1, async (post) => {
        expect(all(await times(100, (n) => sign(post, "buyer", IP, {}, n)), 200)).toBe(true);
      });
    });

    test("150 sign-ups from one address are allowed and the 151st is refused", async () => {
      await withApp(1, async (post) => {
        expect(all(await times(150, (n) => sign(post, "buyer", IP, {}, n)), 200)).toBe(true);
        const next = await sign(post, "buyer", IP, {}, 151);
        expect(next.status).toBe(429);
        expect(next.body.message).toMatch(/Too many accounts created from this connection/);
        expect((await sign(post, "buyer", "203.0.113.151", {}, 152)).status).toBe(200); // another address is unaffected
      });
    });

    test("buyers, vendors, suppliers, affiliates and riders all count toward the same 150", async () => {
      await withApp(1, async (post) => {
        const kinds = ["buyer", "vendor", "supplier", "affiliate", "rider"];
        expect(all(await times(150, (n) => sign(post, kinds[n % 5], IP, {}, n)), 200)).toBe(true); // 30 of each
        for (const kind of kinds) expect((await sign(post, kind, IP, {}, 999)).status).toBe(429); // no type has any allowance left
      });
    });

    test("one type alone can use all 150, so the types never add up to more", async () => {
      await withApp(1, async (post) => {
        expect(all(await times(150, (n) => sign(post, "rider", IP, {}, n)), 200)).toBe(true);
        for (const kind of ["buyer", "vendor", "supplier", "affiliate"]) expect((await sign(post, kind, IP, {}, 999)).status).toBe(429);
      });
    });

    test("different devices behind one address are not treated as one person", async () => {
      await withApp(1, async (post) => {
        // 100 devices, one sign-up each, all from one public address: every one gets through
        expect(all(await times(100, (n) => sign(post, "buyer", IP, { "X-Device-Id": `device-${n}` }, n)), 200)).toBe(true);
        // and one device repeating itself is not refused before the address maximum
        expect(all(await times(40, (n) => sign(post, "buyer", IP, { "X-Device-Id": "same-device" }, 500 + n)), 200)).toBe(true);
      });
    });

    test("a device identifier can never lift the address maximum", async () => {
      await withApp(1, async (post) => {
        // a script that sends a fresh identifier (or none, or a forged one) with every request
        expect(all(await times(150, (n) => sign(post, "buyer", IP, { "X-Device-Id": `fresh-${n}` }, n)), 200)).toBe(true);
        for (const h of [{ "X-Device-Id": "brand-new" }, {}, { "X-Device-Id": "" }, { "X-Device-Id": "a".repeat(500) }]) {
          expect((await sign(post, "vendor", IP, h, 999)).status).toBe(429);
        }
      });
    });

    test("a forged X-Forwarded-For prefix does not get past the maximum", async () => {
      await withApp(1, async (post) => {
        expect(all(await times(150, (n) => sign(post, "buyer", `1.1.${n % 250}.${n % 200}, 198.51.100.70`, {}, n)), 200)).toBe(true);
        expect((await sign(post, "buyer", "9.9.9.9, 198.51.100.70", {}, 999)).status).toBe(429);
      });
    });

    test("a missing or invalid role has its own small allowance and never uses up the 150", async () => {
      await withApp(1, async (post) => {
        const junk = [undefined, "super_admin", "VENDOR", 7, ["vendor"], { $ne: "x" }];
        for (let n = 0; n < 30; n += 1) {
          const role = junk[n % junk.length];
          expect((await post("/register", IP, role === undefined ? {} : { role })).status).toBe(200); // the limiter lets it through; the controller refuses it
        }
        expect((await post("/register", IP, { role: "nonsense" })).status).toBe(429);
        expect((await post("/register", IP, [])).status).toBe(429);
        expect(all(await times(150, (n) => sign(post, "buyer", IP, {}, n)), 200)).toBe(true); // all 150 real sign-ups still available
      });
    });

    test("a staff invitation counts as a buyer sign-up, whatever role it claims", async () => {
      await withApp(1, async (post) => {
        for (let n = 0; n < 150; n += 1) expect((await post("/register", IP, { role: "nonsense", staffInviteToken: "t" })).status).toBe(200);
        expect((await sign(post, "vendor", IP, {}, 999)).status).toBe(429);
      });
    });

    test("without TRUST_PROXY everybody is one address, still capped at 150 in total", async () => {
      await withApp(null, async (post) => {
        for (let n = 0; n < 150; n += 1) expect((await sign(post, "buyer", `203.0.113.${(n % 200) + 1}`, {}, n)).status).toBe(200);
        expect((await sign(post, "vendor", "203.0.113.250", {}, 999)).status).toBe(429);
      });
    });

    test("every sign-up route in the app is behind a registration limiter", () => {
      const limits = require("../src/middleware/rateLimits");
      const first = (router, path) => router.stack.find((l) => l.route && l.route.path === path && l.route.methods.post).route.stack[0].handle;
      expect(first(require("../src/routes/auth.routes"), "/register")).toBe(limits.registerByRole);
      expect(first(require("../src/routes/rider.routes"), "/register")).toBe(limits.registerNetwork);
    });

    test("sign-in limiters are unchanged: no sign-up traffic touches them", async () => {
      await withApp(1, async (post) => {
        await times(50, (n) => sign(post, "buyer", IP, {}, n));
        for (let i = 0; i < 10; i += 1) expect((await post("/login", IP, { correct: false })).status).toBe(400);
        expect((await post("/login", IP, { correct: false })).status).toBe(429);
        expect((await post("/google", IP)).status).toBe(200);
      });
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
