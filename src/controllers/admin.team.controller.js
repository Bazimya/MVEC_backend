// Admin team: Super Admins add administrators, give them a role (a template or
// a custom one) and tick exactly what each may do. Same shape as the seller
// Team & Staff page (staff.controller.js): role -> default permissions ->
// adjustable per member. Enforcement lives in middleware/auth.middleware.js.
//
// Rules this file adds on top of that:
//  * Nobody changes their own access.
//  * Only a full Super Admin can create or change a Super Admin, or grant
//    "Manage the admin team". A delegated admin can only hand out permissions
//    they have themselves.
//  * At least one active full Super Admin always remains.
//  * Access changes need the acting admin's own password (as "Add admin" does).
//  * An administrator with no row keeps FULL access (backward compatible); an
//    access change never deletes a row, so "Remove access" followed by
//    "Restore access" can never turn a restricted member into a full admin.
const bcrypt = require("bcryptjs");
const User = require("../models/User");
const AdminMember = require("../models/AdminMember");
const AuditLog = require("../models/AuditLog");
const access = require("../services/adminAccess.service");
const { normalizePhone, phoneVariants } = require("../utils/sms.util");
const helpers = () => require("./user.controller").teamHelpers; // lazy: user.controller is large

const { SUPER_ADMIN, CUSTOM } = access;
const actorId = (req) => String(req.user._id || req.user.id);
const plain = (member) => member?.toObject?.() || member || null;
const fail = (res, status, message, code) => res.status(status).json({ message, ...(code ? { code } : {}) });

// Permissions sent as ["orders.view"] or { "orders.view": true }.
function readPermissions(input) {
  if (Array.isArray(input)) return input.map(String);
  if (input && typeof input === "object") return Object.entries(input).filter(([, v]) => v === true).map(([k]) => k);
  return null;
}

const isFull = (user, member) => user.role === "super_admin" && access.accessOf(member).full;
const sameSet = (a, b) => a.length === b.length && a.every((k) => b.includes(k));

function viewOf(user, member, lastSeen) {
  const acc = access.accessOf(member);
  const accountStatus = String(user.status || "ACTIVE").toUpperCase();
  const removed = accountStatus !== "ACTIVE";
  const paused = member?.status === "SUSPENDED";
  const preset = member && member.roleKey !== CUSTOM ? access.presetFor(member.roleKey) : [];
  return {
    id: String(user._id),
    name: user.Fullname,
    email: user.email || "",
    phone: user.phone || null,
    roleKey: acc.roleKey,
    roleName: acc.roleName,
    full: acc.full,
    legacy: !member, // an administrator from before the team feature: full access
    permissions: acc.permissions,
    customized: Boolean(member && member.roleKey !== CUSTOM && !acc.full && !sameSet(acc.permissions, preset)),
    status: removed ? "REMOVED" : paused ? "PAUSED" : "ACTIVE",
    lastActiveAt: [member?.lastActiveAt, lastSeen].filter(Boolean).sort((a, b) => new Date(b) - new Date(a))[0] || null,
    createdAt: user.createdAt,
  };
}

async function loadTeam() {
  const [users, members] = await Promise.all([
    User.find({ role: "super_admin" }).select("-password").sort({ createdAt: 1 }),
    AdminMember.find({}),
  ]);
  const byUser = new Map(members.map((m) => [String(m.user), m]));
  // Last audited action, so people from before the team feature also show activity.
  const seen = await Promise.all(users.map((u) => AuditLog.findOne({ actor: u._id }).sort({ createdAt: -1 }).select("createdAt")));
  return users.map((u, i) => viewOf(u, byUser.get(String(u._id)), seen[i]?.createdAt));
}

// Active full Super Admins other than `exceptId`.
async function otherFullAdmins(exceptId) {
  const [users, members] = await Promise.all([User.find({ role: "super_admin", status: "ACTIVE" }).select("_id"), AdminMember.find({})]);
  const byUser = new Map(members.map((m) => [String(m.user), m]));
  return users.filter((u) => String(u._id) !== String(exceptId)).filter((u) => {
    const m = byUser.get(String(u._id));
    return access.accessOf(m).full && (!m || m.status === "ACTIVE");
  }).length;
}

/** What may this actor grant? Returns a problem message or null. */
function grantProblem(req, roleKey, permissions) {
  const mine = req.adminAccess || { full: true, permissions: access.KEYS };
  if (mine.full) return null;
  if (roleKey === SUPER_ADMIN) return "Only a Super Admin can make someone a Super Admin.";
  if (permissions.includes("admins.manage")) return "Only a Super Admin can give access to manage the admin team.";
  const extra = permissions.find((k) => !mine.permissions.includes(k));
  if (extra) return "You can only give access you have yourself.";
  return null;
}

async function confirm(req, res, what) {
  if (await helpers().confirmActor(req)) return true;
  fail(res, 403, `Enter your own password to ${what}.`, "PASSWORD_REQUIRED");
  return false;
}

// Resolves the role + permissions a request asks for. `current` is the member's present state when editing.
function resolveRole(body, current) {
  const roleKey = body.roleKey !== undefined || body.role !== undefined ? String(body.roleKey ?? body.role).trim().toUpperCase() : current?.roleKey;
  if (!roleKey) return { error: "Choose a role." };
  if (roleKey !== CUSTOM && !access.ROLE_KEYS.includes(roleKey)) return { error: "Choose a valid role." };
  let roleName = "";
  if (roleKey === CUSTOM) {
    roleName = String(body.roleName ?? current?.roleName ?? "").trim().slice(0, 60);
    if (roleName.length < 2) return { error: "Give the custom role a name, for example “Referral Manager”." };
  }
  const roleChanged = !current || roleKey !== current.roleKey;
  const sent = readPermissions(body.permissions);
  let permissions;
  if (roleKey === SUPER_ADMIN) permissions = access.KEYS;
  else if (sent) permissions = access.normalize(sent);
  else if (roleChanged) permissions = access.presetFor(roleKey);
  else permissions = access.normalize(current.permissions);
  if (roleKey !== SUPER_ADMIN && !permissions.length) return { error: "Choose at least one permission for this role." };
  return { roleKey, roleName, permissions };
}

function setAudit(res, action, target, detail) {
  res.locals.auditAction = action;
  res.locals.auditTarget = String(target || "");
  res.locals.auditTargetType = "Admin team";
  if (detail) res.locals.auditDetail = detail;
}

// @route GET /api/admin/team
exports.list = async (req, res) => {
  try {
    const mine = req.adminAccess || { full: true, permissions: access.KEYS };
    return res.json({
      members: await loadTeam(),
      groups: access.GROUPS.map((g) => ({ key: g.key, label: g.label, permissions: g.permissions.map(([key, label, requires = []]) => ({ key, label, requires })) })),
      roles: access.ROLES.map((r) => ({ key: r.key, label: r.label, help: r.help, permissions: access.presetFor(r.key) })),
      viewer: { id: actorId(req), full: mine.full, permissions: mine.permissions, canGrantAdminTeam: mine.full },
    });
  } catch (error) {
    console.error("Admin team list failed:", error);
    return fail(res, 500, "Could not load the admin team.");
  }
};

// @route POST /api/admin/team  { name, email, phone, password?, roleKey, roleName?, permissions?, currentPassword }
exports.create = async (req, res) => {
  let created;
  try {
    const h = helpers();
    const input = h.readTeamInput(req.body);
    if (req.body.phone && !input.phone) return fail(res, 400, "Enter a valid Rwandan phone number (e.g. 0788123456).");
    const role = resolveRole(req.body, null);
    if (role.error) return fail(res, 400, role.error);
    const blocked = grantProblem(req, role.roleKey, role.permissions);
    if (blocked) return fail(res, 403, blocked, "ADMIN_PERMISSION");
    const password = req.body.password;
    if (password !== undefined && password !== "" && (typeof password !== "string" || password.length < 8)) return fail(res, 400, "A temporary password needs at least 8 characters.");
    if (!(await confirm(req, res, "add an administrator"))) return undefined;
    const problem = await h.newAccountProblem(input);
    if (problem) return fail(res, 400, problem);

    created = await h.createTeamAccount({ ...input, role: "super_admin" });
    if (password) { created.password = await bcrypt.hash(password, 10); await created.save(); }
    const member = await AdminMember.create({
      user: created._id, roleKey: role.roleKey, roleName: role.roleName, permissions: role.permissions,
      status: "ACTIVE", createdBy: actorId(req), updatedBy: actorId(req),
    });
    const emailed = password ? false : await h.sendWelcome(created, `an administrator (${access.accessOf(member).roleName})`);
    setAudit(res, `Admin team member added: ${created.Fullname} (${access.accessOf(member).roleName})`, created._id, { role: role.roleKey, roleName: role.roleName, permissions: role.permissions });
    return res.status(201).json({
      message: password
        ? `${created.Fullname} was added. Share the temporary password with them securely.`
        : h.createdMessage(created, emailed),
      member: viewOf(created, member, null), emailed,
    });
  } catch (error) {
    console.error("Adding admin team member failed:", error);
    if (created) await User.deleteOne({ _id: created._id }).catch(() => {});
    if (error.code === 11000) return fail(res, 409, "Email or phone already in use");
    return fail(res, 500, "Could not add the team member. Please try again.");
  }
};

// Loads the target admin and applies the rules every change shares. Returns { user, member } or null (response sent).
async function targetFor(req, res, what) {
  const user = await User.findById(req.params.id);
  if (!user || user.role !== "super_admin") { fail(res, 404, "Administrator not found."); return null; }
  if (String(user._id) === actorId(req)) { fail(res, 400, "You can't change your own access. Ask another Super Admin."); return null; }
  const member = await AdminMember.findOne({ user: user._id });
  if (!req.adminAccess?.full && isFull(user, member)) { fail(res, 403, "Only a Super Admin can change a Super Admin.", "ADMIN_PERMISSION"); return null; }
  return { user, member, what };
}

// @route PUT /api/admin/team/:id  { name?, phone?, roleKey?, roleName?, permissions?, currentPassword }
exports.update = async (req, res) => {
  try {
    const target = await targetFor(req, res);
    if (!target) return undefined;
    const { user, member } = target;
    const detailsChanged = req.body.name !== undefined || req.body.phone !== undefined;
    const accessChanged = ["roleKey", "role", "roleName", "permissions"].some((k) => req.body[k] !== undefined);
    if (!detailsChanged && !accessChanged) return fail(res, 400, "Nothing to change.");

    let next = null;
    if (accessChanged) {
      next = resolveRole(req.body, member ? { roleKey: member.roleKey, roleName: member.roleName, permissions: member.permissions } : { roleKey: SUPER_ADMIN, roleName: "", permissions: access.KEYS });
      if (next.error) return fail(res, 400, next.error);
      const blocked = grantProblem(req, next.roleKey, next.permissions);
      if (blocked) return fail(res, 403, blocked, "ADMIN_PERMISSION");
      // Taking a Super Admin's full access away must leave another one.
      if (isFull(user, member) && next.roleKey !== SUPER_ADMIN && (await otherFullAdmins(user._id)) < 1) {
        return fail(res, 400, "Ikiguzi needs at least one active Super Admin. Make someone else a Super Admin first.");
      }
      if (!(await confirm(req, res, "change an administrator's access"))) return undefined;
    }

    if (detailsChanged) {
      const name = String(req.body.name ?? user.Fullname).trim().slice(0, 120);
      if (name.length < 2) return fail(res, 400, "Enter their full name.");
      user.Fullname = name;
      if (req.body.phone !== undefined) {
        const phone = req.body.phone ? normalizePhone(req.body.phone) : null;
        if (req.body.phone && !phone) return fail(res, 400, "Enter a valid Rwandan phone number (e.g. 0788123456).");
        if (phone && (await User.exists({ phone: { $in: phoneVariants(phone) }, _id: { $ne: user._id } }))) return fail(res, 400, "An account already uses this phone number.");
        user.phone = phone ? `0${phone.slice(4)}` : undefined;
      }
      await user.save();
    }

    let saved = member;
    const before = access.accessOf(member);
    if (next) {
      const set = { roleKey: next.roleKey, roleName: next.roleName, permissions: next.permissions, updatedBy: actorId(req) };
      if (member) { await AdminMember.updateOne({ _id: member._id }, { $set: set }); saved = await AdminMember.findOne({ _id: member._id }); }
      else saved = await AdminMember.create({ user: user._id, status: "ACTIVE", createdBy: actorId(req), ...set });
      const now = access.accessOf(saved);
      const added = now.permissions.filter((k) => !before.permissions.includes(k));
      const removed = before.permissions.filter((k) => !now.permissions.includes(k));
      setAudit(res, `Admin access changed for ${user.Fullname}: ${before.roleName} → ${now.roleName}`, user._id, { from: before.roleName, to: now.roleName, added, removed });
    } else {
      setAudit(res, `Admin details changed for ${user.Fullname}`, user._id, { name: req.body.name, phone: req.body.phone });
    }
    return res.json({ message: next ? `Access updated for ${user.Fullname}. It applies on their next action.` : "Details saved.", member: viewOf(user, saved, null) });
  } catch (error) {
    console.error("Updating admin team member failed:", error);
    return fail(res, 500, "Could not save the changes. Please try again.");
  }
};

// @route POST /api/admin/team/:id/status  { active: boolean, currentPassword }   pause / resume
exports.setStatus = async (req, res) => {
  try {
    const target = await targetFor(req, res);
    if (!target) return undefined;
    const { user, member } = target;
    const active = req.body.active === true;
    if (!active && isFull(user, member) && (await otherFullAdmins(user._id)) < 1) return fail(res, 400, "Ikiguzi needs at least one active Super Admin.");
    if (!(await confirm(req, res, `${active ? "resume" : "pause"} an administrator`))) return undefined;
    let saved = member;
    if (member) await AdminMember.updateOne({ _id: member._id }, { $set: { status: active ? "ACTIVE" : "SUSPENDED", updatedBy: actorId(req) } });
    else await AdminMember.create({ user: user._id, roleKey: SUPER_ADMIN, permissions: access.KEYS, status: active ? "ACTIVE" : "SUSPENDED", createdBy: actorId(req), updatedBy: actorId(req) });
    saved = await AdminMember.findOne({ user: user._id });
    setAudit(res, active ? `Admin access resumed for ${user.Fullname}` : `Admin access paused for ${user.Fullname}`, user._id, { active });
    return res.json({ message: active ? `${user.Fullname} can use the admin dashboard again.` : `${user.Fullname} is paused and can't use the admin dashboard until resumed.`, member: viewOf(user, saved, null) });
  } catch (error) {
    console.error("Pausing admin failed:", error);
    return fail(res, 500, "Could not change their access. Please try again.");
  }
};

// @route POST /api/admin/team/:id/access  { active: boolean, currentPassword }   remove / restore
exports.setAccess = async (req, res) => {
  try {
    const target = await targetFor(req, res);
    if (!target) return undefined;
    const { user, member } = target;
    const active = req.body.active === true;
    if (!active && isFull(user, member) && (await otherFullAdmins(user._id)) < 1) return fail(res, 400, "Ikiguzi needs at least one active Super Admin.");
    if (!(await confirm(req, res, `${active ? "restore" : "remove"} admin access`))) return undefined;
    user.status = active ? "ACTIVE" : "BLOCK"; // the saved role and permissions stay, so restoring brings back the same access
    await user.save();
    setAudit(res, active ? `Admin access restored for ${user.Fullname}` : `Admin access removed for ${user.Fullname}`, user._id, { active });
    return res.json({ message: active ? `${user.Fullname} has admin access again.` : `${user.Fullname} no longer has admin access.`, member: viewOf(user, member, null) });
  } catch (error) {
    console.error("Changing admin access failed:", error);
    return fail(res, 500, "Could not change admin access. Please try again.");
  }
};

// @route GET /api/admin/team/activity?memberId=&limit=
exports.activity = async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
    const filter = {};
    if (req.query.memberId) filter.actor = String(req.query.memberId);
    else filter.actor = { $in: (await User.find({ role: "super_admin" }).select("_id")).map((u) => u._id) };
    const rows = await AuditLog.find(filter).sort({ createdAt: -1 }).limit(limit);
    return res.json({ activity: rows.map((a) => ({ id: a._id, actorId: a.actor, name: a.actorName, action: a.action, path: a.path, at: a.createdAt })) });
  } catch (error) {
    return fail(res, 500, "Could not load the activity.");
  }
};

exports._internals = { resolveRole, grantProblem, viewOf };
