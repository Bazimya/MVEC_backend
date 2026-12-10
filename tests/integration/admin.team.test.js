require("../helpers/jest-shim"); // Jest-style API on node:test
const db = require("../helpers/mysql"); // MySQL test database (first, before models)
const fs = require("fs");
const path = require("path");
const request = require("supertest");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");

const importedApp = require("../../server");
const app = importedApp.app || importedApp.default || importedApp;
const User = require("../../src/models/User");
const AdminMember = require("../../src/models/AdminMember");
const AuditLog = require("../../src/models/AuditLog");
const access = require("../../src/services/adminAccess.service");

const SECRET = process.env.JWT_SECRET || "test_secret_key";
const PASSWORD = "Owner@12345";
// The test shim has no toMatchObject: compare only the listed fields.
const pick = (obj, like) => Object.fromEntries(Object.keys(like).map((k) => [k, obj?.[k]]));
const tokenOf = (u) => jwt.sign({ userId: u._id }, SECRET);
const as = (u) => ({ Authorization: `Bearer ${tokenOf(u)}` });

describe("Admin team: roles, custom roles and permission enforcement", () => {
  let owner;
  let n = 0;

  beforeAll(() => { process.env.JWT_SECRET = SECRET; });
  beforeEach(async () => {
    await db.reset();
    n = 0;
    // An administrator from BEFORE the team feature: no admin_members row.
    owner = await User.create({ Fullname: "Owner Admin", email: "owner@mvec.rw", password: await bcrypt.hash(PASSWORD, 10), phone: "0788000001", role: "super_admin", isOnboarded: true });
  });

  // Adds a team member through the API as `by` and returns { user, token }.
  async function addMember(body, by = owner) {
    n += 1;
    const res = await request(app).post("/api/admin/team").set(as(by)).send({
      name: `Member ${n}`, email: `member${n}@mvec.rw`, phone: `07881110${String(n).padStart(2, "0")}`, currentPassword: PASSWORD, ...body,
    });
    return res;
  }
  const userOf = async (res) => User.findById(res.body.member.id);

  test("an existing administrator keeps full access (no row, nothing to migrate)", async () => {
    expect(await AdminMember.countDocuments({})).toBe(0);
    for (const url of ["/api/admin/overview", "/api/admin/ledger", "/api/admin/operations-settings", "/api/admin/commissions", "/api/admin/team"]) {
      const res = await request(app).get(url).set(as(owner));
      expect(res.status).toBe(200);
    }
    const me = await request(app).get("/api/auth/me").set(as(owner));
    expect(pick(me.body.user.adminAccess, { full: true, roleKey: "SUPER_ADMIN" })).toEqual({ full: true, roleKey: "SUPER_ADMIN" });
  });

  test("the Super Admin creates a Finance Officer who gets the role's default permissions", async () => {
    const res = await addMember({ roleKey: "FINANCE_OFFICER" });
    expect(res.status).toBe(201);
    expect(res.body.member.roleName).toBe("Finance Officer");
    expect(res.body.member.permissions).toEqual(access.presetFor("FINANCE_OFFICER"));
    expect(res.body.member.permissions).toContain("payouts.approve");
    expect(res.body.member.permissions).not.toContain("admins.manage");
    expect((await userOf(res)).role).toBe("super_admin");
  });

  test("permissions can be removed, and what was removed is refused by the server", async () => {
    const created = await addMember({ roleKey: "FINANCE_OFFICER" });
    const fin = await userOf(created);
    expect((await request(app).get("/api/admin/vendor-payouts").set(as(fin))).status).toBe(200);
    expect((await request(app).get("/api/admin/ledger").set(as(fin))).status).toBe(200);

    const trimmed = access.presetFor("FINANCE_OFFICER").filter((k) => !["payouts.approve", "payouts.reject", "ledger.view", "reconcile.run"].includes(k));
    const upd = await request(app).put(`/api/admin/team/${fin._id}`).set(as(owner)).send({ permissions: trimmed, currentPassword: PASSWORD });
    expect(upd.status).toBe(200);
    expect(upd.body.member.permissions).not.toContain("payouts.approve");
    expect(upd.body.member.customized).toBe(true);
    expect(upd.body.member.roleKey).toBe("FINANCE_OFFICER"); // the role stays, only the ticks changed

    // takes effect on the very next request
    expect((await request(app).get("/api/admin/ledger").set(as(fin))).status).toBe(403);
    expect((await request(app).post("/api/admin/vendor-payouts/abc/approve").set(as(fin))).status).toBe(403);
    expect((await request(app).post("/api/admin/reconcile").set(as(fin))).status).toBe(403);
    expect((await request(app).get("/api/admin/vendor-payouts").set(as(fin))).status).toBe(200); // still allowed
  });

  test("a Finance Officer cannot create admins, change commission or settings, or open the team page", async () => {
    const fin = await userOf(await addMember({ roleKey: "FINANCE_OFFICER" }));
    const body = { name: "Sneaky", email: "sneaky@mvec.rw", phone: "0788222222", roleKey: "SUPER_ADMIN", currentPassword: PASSWORD };
    for (const [method, url] of [["post", "/api/admin/team"], ["post", "/api/users/admins"], ["post", "/api/admin/commissions"], ["put", "/api/admin/commission-settings"], ["put", "/api/admin/operations-settings"], ["get", "/api/admin/team"]]) {
      const res = await request(app)[method](url).set(as(fin)).send(body);
      expect([url, res.status]).toEqual([url, 403]);
    }
    expect(await User.countDocuments({ role: "super_admin" })).toBe(2);
    // …and cannot grant themselves more by editing their own record
    const self = await request(app).put(`/api/admin/team/${fin._id}`).set(as(fin)).send({ permissions: access.KEYS, currentPassword: PASSWORD });
    expect(self.status).toBe(403);
  });

  test("a Customer Support Agent cannot reach financial or admin-management APIs by typing the URL", async () => {
    const agent = await userOf(await addMember({ roleKey: "SUPPORT_AGENT" }));
    for (const url of ["/api/admin/ledger", "/api/admin/payments", "/api/admin/earnings", "/api/admin/vendor-payouts", "/api/admin/commissions", "/api/admin/disbursements", "/api/admin/payouts/balance", "/api/admin/audit-logs", "/api/admin/operations-settings", "/api/admin/vendors", "/api/admin/analytics", "/api/reports/summary", "/api/ad-bookings/admin", "/api/returns/admin", "/api/affiliates"]) {
      const res = await request(app).get(url).set(as(agent));
      expect([url, res.status]).toEqual([url, 403]);
    }
    expect((await request(app).post("/api/admin/payouts/request").set(as(agent)).send({ amount: 5 })).status).toBe(403);
    // what the role does include works
    expect((await request(app).get("/api/support/cases").set(as(agent))).status).toBe(200);
    expect((await request(app).get("/api/users").set(as(agent))).status).toBe(200);
    expect((await request(app).get("/api/notifications").set(as(agent))).status).toBe(200);
    expect((await request(app).get("/api/notifications/mine").set(as(agent))).status).toBe(200);
  });

  test("a custom Referral Manager can be created with a name and only the chosen permissions", async () => {
    const res = await addMember({ roleKey: "CUSTOM", roleName: "Referral Manager", permissions: ["affiliates.view", "transfers.manage"] });
    expect(res.status).toBe(201);
    expect(pick(res.body.member, { roleKey: 1, roleName: 1 })).toEqual({ roleKey: "CUSTOM", roleName: "Referral Manager" });
    // "manage" pulls in the view permission it needs
    expect(res.body.member.permissions).toEqual(["affiliates.view", "transfers.view", "transfers.manage"]);
    const manager = await userOf(res);
    expect((await request(app).get("/api/affiliates").set(as(manager))).status).toBe(200);
    expect((await request(app).get("/api/affiliates/admin/payouts").set(as(manager))).status).toBe(200);
    expect((await request(app).get("/api/admin/vendors").set(as(manager))).status).toBe(403);
    expect((await request(app).get("/api/admin/ledger").set(as(manager))).status).toBe(403);
    const me = await request(app).get("/api/auth/me").set(as(manager));
    expect(pick(me.body.user.adminAccess, { full: 1, roleName: 1, permissions: 1 })).toEqual({ full: false, roleName: "Referral Manager", permissions: ["affiliates.view", "transfers.view", "transfers.manage"] });

    const noName = await addMember({ roleKey: "CUSTOM", permissions: ["affiliates.view"] });
    expect(noName.status).toBe(400);
    const empty = await addMember({ roleKey: "CUSTOM", roleName: "Nobody", permissions: [] });
    expect(empty.status).toBe(400);
    const unknownKeys = await addMember({ roleKey: "CUSTOM", roleName: "Ghost", permissions: ["not.a.permission"] });
    expect(unknownKeys.status).toBe(400);
  });

  test("editing keeps the saved permissions; changing the role resets to its template; details change alone", async () => {
    const res = await addMember({ roleKey: "CUSTOM", roleName: "Referral Manager", permissions: ["affiliates.view"] });
    const member = await userOf(res);
    const listed = (await request(app).get("/api/admin/team").set(as(owner))).body.members.find((m) => m.id === String(member._id));
    expect(listed.permissions).toEqual(["affiliates.view"]);

    const rename = await request(app).put(`/api/admin/team/${member._id}`).set(as(owner)).send({ name: "Referral Lead" });
    expect(rename.status).toBe(200); // details only: no password needed, access untouched
    expect(rename.body.member.permissions).toEqual(["affiliates.view"]);
    expect(rename.body.member.name).toBe("Referral Lead");

    const noPassword = await request(app).put(`/api/admin/team/${member._id}`).set(as(owner)).send({ roleKey: "SUPPORT_AGENT" });
    expect(noPassword.status).toBe(403);
    const reset = await request(app).put(`/api/admin/team/${member._id}`).set(as(owner)).send({ roleKey: "SUPPORT_AGENT", currentPassword: PASSWORD });
    expect(reset.body.member.permissions).toEqual(access.presetFor("SUPPORT_AGENT"));
    expect(reset.body.member.customized).toBe(false);
  });

  test("pausing and removing stop access at once, restoring brings back the SAME access", async () => {
    const fin = await userOf(await addMember({ roleKey: "FINANCE_OFFICER" }));
    expect((await request(app).get("/api/admin/payments").set(as(fin))).status).toBe(200);

    const paused = await request(app).post(`/api/admin/team/${fin._id}/status`).set(as(owner)).send({ active: false, currentPassword: PASSWORD });
    expect(paused.body.member.status).toBe("PAUSED");
    expect((await request(app).get("/api/admin/payments").set(as(fin))).status).toBe(403);
    const pausedMe = await request(app).get("/api/auth/me").set(as(fin)); // own account still readable, to show the notice
    expect(pausedMe.status).toBe(200);
    expect(pick(pausedMe.body.user.adminAccess, { paused: 1, full: 1, permissions: 1 })).toEqual({ paused: true, full: false, permissions: [] });
    await request(app).post(`/api/admin/team/${fin._id}/status`).set(as(owner)).send({ active: true, currentPassword: PASSWORD });
    expect((await request(app).get("/api/admin/payments").set(as(fin))).status).toBe(200);

    const removed = await request(app).post(`/api/admin/team/${fin._id}/access`).set(as(owner)).send({ active: false, currentPassword: PASSWORD });
    expect(removed.body.member.status).toBe("REMOVED");
    expect((await request(app).get("/api/admin/payments").set(as(fin))).status).toBe(403);
    const restored = await request(app).post(`/api/admin/team/${fin._id}/access`).set(as(owner)).send({ active: true, currentPassword: PASSWORD });
    expect(restored.body.member.roleKey).toBe("FINANCE_OFFICER");
    // a restricted member must never come back as a full admin
    expect((await request(app).get("/api/admin/payments").set(as(fin))).status).toBe(200);
    expect((await request(app).get("/api/admin/commissions").set(as(fin))).status).toBe(200); // commission.view is in the template
    expect((await request(app).post("/api/admin/commissions").set(as(fin)).send({})).status).toBe(403);
    expect((await request(app).get("/api/admin/team").set(as(fin))).status).toBe(403);
  });

  test("nobody changes their own access, and a Super Admin can only be changed by another Super Admin", async () => {
    const self = await request(app).post(`/api/admin/team/${owner._id}/access`).set(as(owner)).send({ active: false, currentPassword: PASSWORD });
    expect(self.status).toBe(400);
    const selfEdit = await request(app).put(`/api/admin/team/${owner._id}`).set(as(owner)).send({ roleKey: "SUPPORT_AGENT", currentPassword: PASSWORD });
    expect(selfEdit.status).toBe(400);

    // a second Super Admin: now the first can be demoted by the second but not the last one
    const second = await userOf(await addMember({ roleKey: "SUPER_ADMIN" }));
    const demote = await request(app).put(`/api/admin/team/${owner._id}`).set(as(second)).send({ roleKey: "SUPPORT_AGENT", currentPassword: PASSWORD });
    expect(demote.status).toBe(403); // second's password is random: confirmed by their own password only
    const secondPw = await User.findById(second._id); secondPw.password = await bcrypt.hash("Second@12345", 10); await secondPw.save();
    const demoted = await request(app).put(`/api/admin/team/${owner._id}`).set(as(second)).send({ roleKey: "SUPPORT_AGENT", currentPassword: "Second@12345" });
    expect(demoted.status).toBe(200);
    // second is now the only full admin: the restricted owner can't touch them
    const ownerNow = await User.findById(owner._id);
    expect((await request(app).post(`/api/admin/team/${second._id}/status`).set(as(ownerNow)).send({ active: false, currentPassword: PASSWORD })).status).toBe(403);
    // A Super Admin always has another one to hand over to: the acting admin. The
    // "needs at least one" guard in the controller is defence in depth on top of that.
    expect(await User.countDocuments({ role: "super_admin", status: "ACTIVE" })).toBe(2);
  });

  test("a delegated admin manager can only hand out what they have and can't make Super Admins", async () => {
    const lead = await userOf(await addMember({ roleKey: "CUSTOM", roleName: "Team Lead", permissions: ["admins.manage", "orders.view", "users.view"] }));
    await User.updateOne({ _id: lead._id }, { $set: { password: await bcrypt.hash("Lead@12345", 10) } });
    const pw = { currentPassword: "Lead@12345" };
    const base = (n2) => ({ name: `Lead hire ${n2}`, email: `hire${n2}@mvec.rw`, phone: `078833300${n2}` });

    expect((await request(app).get("/api/admin/team").set(as(lead))).status).toBe(200);
    const superTry = await request(app).post("/api/admin/team").set(as(lead)).send({ ...base(1), ...pw, roleKey: "SUPER_ADMIN" });
    expect(superTry.status).toBe(403);
    const moreThanMine = await request(app).post("/api/admin/team").set(as(lead)).send({ ...base(2), ...pw, roleKey: "FINANCE_OFFICER" });
    expect(moreThanMine.status).toBe(403);
    const grantTeam = await request(app).post("/api/admin/team").set(as(lead)).send({ ...base(3), ...pw, roleKey: "CUSTOM", roleName: "Clone", permissions: ["admins.manage"] });
    expect(grantTeam.status).toBe(403);
    const ok = await request(app).post("/api/admin/team").set(as(lead)).send({ ...base(4), ...pw, roleKey: "CUSTOM", roleName: "Viewer", permissions: ["orders.view"] });
    expect(ok.status).toBe(201);
    // can't touch a full Super Admin, and can't take over an admin via the Users page
    expect((await request(app).put(`/api/admin/team/${owner._id}`).set(as(lead)).send({ name: "Hacked" })).status).toBe(403);
    expect((await request(app).patch(`/api/users/${owner._id}`).set(as(lead)).send({ email: "evil@example.com" })).status).toBe(403);
  });

  test("user edits split into edit and block permissions", async () => {
    const blocker = await userOf(await addMember({ roleKey: "TRUST_SAFETY_OFFICER" }));
    const shopper = await User.create({ Fullname: "Shopper", email: "shop@x.rw", password: "password123", phone: "0788777001", role: "buyer" });
    expect((await request(app).patch(`/api/users/${shopper._id}`).set(as(blocker)).send({ status: "BLOCK" })).status).toBe(200);
    expect((await request(app).patch(`/api/users/${shopper._id}`).set(as(blocker)).send({ email: "new@x.rw" })).status).toBe(403);
    expect((await request(app).patch(`/api/users/${shopper._id}`).set(as(blocker)).send({ status: "ACTIVE", Fullname: "Renamed" })).status).toBe(403);
  });

  test("the attention queue and the search only show what the member may open", async () => {
    const fin = await userOf(await addMember({ roleKey: "FINANCE_OFFICER" }));
    const queue = await request(app).get("/api/admin/attention").set(as(fin));
    expect(queue.status).toBe(200);
    const keys = queue.body.items.map((i) => i.key);
    expect(keys).toContain("manualRefunds");
    expect(keys).not.toContain("vendors");
    expect(keys).not.toContain("support");
    const search = await request(app).get("/api/search/portal?q=owner").set(as(fin));
    expect(search.status).toBe(200);
    expect(search.body.groups.find((g) => g.key === "users")).toBeUndefined(); // no users.view
  });

  test("team changes are written to the audit log with who changed what", async () => {
    const created = await addMember({ roleKey: "CUSTOM", roleName: "Referral Manager", permissions: ["affiliates.view"] });
    const member = await userOf(created);
    await request(app).put(`/api/admin/team/${member._id}`).set(as(owner)).send({ permissions: ["affiliates.view", "users.view"], currentPassword: PASSWORD });
    await new Promise((r) => setTimeout(r, 200));
    const logs = await AuditLog.find({ actor: owner._id }).sort({ createdAt: 1 });
    const text = logs.map((l) => l.action).join(" | ");
    expect(text).toMatch(/Admin team member added: Member 1 \(Referral Manager\)/);
    expect(text).toMatch(/Admin access changed for Member 1/);
    const change = logs.find((l) => /access changed/.test(l.action));
    expect(change.detail.added).toEqual(["users.view"]);
    expect(JSON.stringify(logs.map((l) => l.detail))).not.toMatch(/Owner@12345/); // passwords never logged
  });

  test("a team member's own account basics keep working (sign-in data, notifications, profile)", async () => {
    const agent = await userOf(await addMember({ roleKey: "CATALOGUE_MODERATOR" }));
    expect((await request(app).get("/api/auth/me").set(as(agent))).status).toBe(200);
    expect((await request(app).get("/api/notifications/mine").set(as(agent))).status).toBe(200);
    expect((await request(app).get("/api/products")).status).toBe(200);
  });
});

// Every route a super_admin can reach must have an explicit rule: an unlisted
// one would silently be "owner only" (safe) but is more likely a forgotten rule.
describe("Admin permission rules cover every admin route", () => {
  // Routes where the default is the intended behaviour: they belong to sellers,
  // suppliers or buyers and only list super_admin so an admin who also sells works.
  // Restricted admins can't do them (writes default to owner-only).
  const SELLER_SIDE = [
    /^POST \/api\/vendors\/become-seller$/,
    /^POST \/api\/reviews\/x\/reply$/,
    /^(POST|GET) \/api\/shipping\/(zones|zones\/mine|preview)$/,
    /^POST \/api\/promotions$/, /^GET \/api\/promotions/,
    /^POST \/api\/products/, /^(PUT|PATCH|DELETE) \/api\/products/, /^GET \/api\/products/,
    /^(GET|POST) \/api\/wholesale\/orders/,
    /^(GET|POST|PUT|PATCH|DELETE) \/api\/(stores|vendor|vendors|payouts|staff|suppliers|quotes|affiliates\/vendor)/,
    /^(GET|POST) \/api\/users\/vendor/,
    /^POST \/api\/uploads/,
    /^POST \/api\/returns\/x\/(approve|reject|received|refund)$/, /^GET \/api\/returns\/seller$/,
  ];

  test("no route accessible to super_admin lacks a rule (or a reviewed reason)", () => {
    const server = fs.readFileSync(path.join(__dirname, "../../server.js"), "utf8");
    const mounts = [...server.matchAll(/app\.use\("([^"]+)",\s*require\("([^"]+)"\)\)/g)].map((m) => [m[1], m[2]]).filter(([prefix]) => prefix.startsWith("/api"));
    expect(mounts.length).toBeGreaterThan(30);
    const unmapped = [];
    let admin = 0;
    for (const [prefix, file] of mounts) {
      const router = require(path.resolve(__dirname, "../..", file));
      let routerRoles = null;
      for (const layer of router.stack || []) {
        if (!layer.route) { if (layer.handle?.roles) routerRoles = layer.handle.roles; continue; }
        const own = layer.route.stack.find((h) => h.handle?.roles)?.handle.roles;
        const roles = own || routerRoles;
        if (!roles || !roles.includes("super_admin")) continue;
        const routePath = (Array.isArray(layer.route.path) ? layer.route.path[0] : layer.route.path);
        const full = (prefix + (routePath === "/" ? "" : routePath)).replace(/:[A-Za-z]+/g, "x");
        for (const method of Object.keys(layer.route.methods)) {
          const M = method.toUpperCase();
          admin += 1;
          const rule = access.explicitRule(M, full, {});
          if (rule) continue;
          if (SELLER_SIDE.some((re) => re.test(`${M} ${full}`))) continue;
          unmapped.push(`${M} ${full}`);
        }
      }
    }
    expect(admin).toBeGreaterThan(40);
    expect(unmapped).toEqual([]);
  });

  test("restricted admins are denied unlisted admin routes and unlisted writes by default", () => {
    expect(access.requiredPermission("GET", "/api/admin/some-new-page")).toBe(access.OWNER_ONLY);
    expect(access.requiredPermission("POST", "/api/anything/new")).toBe(access.OWNER_ONLY);
    expect(access.requiredPermission("GET", "/api/products")).toBe(access.ALWAYS);
  });

  test("every permission has real functionality behind it", () => {
    const used = new Set();
    const collect = (need) => { if (typeof need === "string") used.add(need); else if (need?.any || need?.all) (need.any || need.all).forEach((k) => used.add(k)); };
    const probe = [
      ["GET", "/api/admin/overview"], ["GET", "/api/admin/analytics"], ["GET", "/api/reports/summary"], ["GET", "/api/admin/risk"], ["GET", "/api/abuse-reports"], ["PATCH", "/api/abuse-reports/x"],
    ];
    probe.forEach(([m, p]) => collect(access.explicitRule(m, p, {})));
    expect(used.size).toBeGreaterThan(2);
    // each permission key appears in at least one rule: read the rule table source
    const source = fs.readFileSync(path.join(__dirname, "../../src/services/adminAccess.service.js"), "utf8").split("const RULES = [")[1];
    const unused = access.KEYS.filter((k) => !source.includes(`"${k}"`));
    expect(unused).toEqual([]);
  });
});
