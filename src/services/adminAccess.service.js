// What each administrator may do. Same idea as staffAccess.service.js for
// seller staff: a permission catalog, role templates, and ONE table that says
// which permission a request needs (so no route can be forgotten and the
// check never depends on the frontend).
//
// An admin account is a `super_admin` user. It has FULL access unless an
// `admin_members` row restricts it, so every administrator that existed
// before this feature keeps working exactly as before.
//
// `protect` (middleware/auth.middleware.js) calls requiredPermission() for
// every request of a restricted admin and refuses what the role does not include.

const ALWAYS = "ALWAYS"; // any signed-in admin (own account, own notifications, buying as a shopper…)
const OWNER_ONLY = "OWNER_ONLY"; // full super admins only

// [key, label, requires]. `requires` are view permissions a manage permission
// cannot work without: they are added automatically (server and form).
const GROUPS = [
  { key: "orders", label: "Orders & operations", permissions: [
    ["orders.view", "View orders, deliveries, wholesale orders and quotes"],
    ["deliveries.manage", "Hand a parcel to another rider", ["orders.view"]],
    ["orders.intervene", "Step into an order's delivery (audited, reason required)", ["orders.view"]],
    ["wholesale.manage", "Settle wholesale problems (pay supplier, refund seller, restock)", ["orders.view"]],
  ] },
  { key: "cases", label: "Disputes & returns", permissions: [
    ["disputes.view", "View disputes"],
    ["disputes.decide", "Decide disputes", ["disputes.view"]],
    ["returns.view", "View returns"],
    ["returns.decide", "Decide returns the seller declined", ["returns.view"]],
  ] },
  { key: "onboarding", label: "Onboarding & verification", permissions: [
    ["sellers.view", "View seller applications and their documents"],
    ["sellers.manage", "Approve, reject, suspend or restore sellers", ["sellers.view"]],
    ["suppliers.view", "View suppliers and their documents"],
    ["suppliers.manage", "Approve, reject, suspend or restore suppliers", ["suppliers.view"]],
    ["affiliates.view", "View affiliates"],
    ["riders.view", "View riders"],
    ["riders.manage", "Approve, reject or suspend riders, and add couriers", ["riders.view"]],
  ] },
  { key: "people", label: "People", permissions: [
    ["users.view", "View users"],
    ["users.edit", "Edit user details", ["users.view"]],
    ["users.block", "Block and unblock users", ["users.view"]],
    ["admins.manage", "Manage the admin team (add members, change access)"],
  ] },
  { key: "finance", label: "Finance", permissions: [
    ["payments.view", "View payments"],
    ["earnings.view", "View Ikiguzi earnings and wallet"],
    ["wallet.manage", "Record Ikiguzi wallet withdrawals", ["earnings.view"]],
    ["payouts.view", "View seller and supplier payouts"],
    ["payouts.approve", "Approve seller payouts and mark them paid", ["payouts.view"]],
    ["payouts.reject", "Reject seller payouts", ["payouts.view"]],
    ["transfers.view", "View refunds and affiliate withdrawals"],
    ["transfers.manage", "Retry or complete refunds and affiliate withdrawals", ["transfers.view"]],
    ["ledger.view", "View the financial ledger"],
    ["escrow.manage", "Hold or release seller payments (escrow)", ["ledger.view"]],
    ["reconcile.run", "Run financial reconciliation", ["ledger.view"]],
    ["commission.view", "View commission rules"],
    ["commission.manage", "Create, edit and delete commission rules", ["commission.view"]],
  ] },
  { key: "catalogue", label: "Catalogue", permissions: [
    ["products.view", "View products and reviews"],
    ["categories.manage", "Create, edit and delete categories"],
  ] },
  { key: "growth", label: "Growth", permissions: [
    ["ads.view", "View advertising"],
    ["ads.manage", "Approve, reject, pause or remove ads", ["ads.view"]],
    ["subscriptions.view", "View subscriptions"],
    ["subscriptions.manage", "Change a subscription's status", ["subscriptions.view"]],
  ] },
  { key: "insights", label: "Insights & risk", permissions: [
    ["analytics.view", "View analytics and reports"],
    ["risk.view", "View fraud & risk and trust scores"],
    ["risk.manage", "Handle abuse reports", ["risk.view"]],
  ] },
  { key: "platform", label: "Platform", permissions: [
    ["settings.view", "View platform settings"],
    ["settings.manage", "Change platform settings and translations", ["settings.view"]],
    ["audit.view", "View the audit log"],
  ] },
  { key: "communication", label: "Communication", permissions: [
    ["support.view", "View support cases"],
    ["support.reply", "Reply to and close support cases", ["support.view"]],
    ["messages.use", "Use Messages"],
    ["notifications.send", "View and send notifications"],
  ] },
];

const PERMISSIONS = GROUPS.flatMap((g) => g.permissions.map(([key, label, requires = []]) => ({ key, label, requires, group: g.key })));
const KEYS = PERMISSIONS.map((p) => p.key);
const REQUIRES = Object.fromEntries(PERMISSIONS.map((p) => [p.key, p.requires]));
const LABEL = Object.fromEntries(PERMISSIONS.map((p) => [p.key, p.label]));

const SUPER_ADMIN = "SUPER_ADMIN";
const CUSTOM = "CUSTOM";

// Starting points, not limits: the Super Admin can change any of them for a member.
const ROLES = [
  { key: SUPER_ADMIN, label: "Super Admin / Owner", help: "Full access, including the admin team, platform settings and sensitive money controls. Keep this to very few people.", permissions: KEYS },
  { key: "OPERATIONS_MANAGER", label: "Operations Manager", help: "Orders, deliveries, riders and returns, plus audited step-ins.",
    permissions: ["orders.view", "deliveries.manage", "orders.intervene", "riders.view", "riders.manage", "returns.view", "returns.decide"] },
  { key: "ONBOARDING_OFFICER", label: "Onboarding & Verification Officer", help: "Reviews sellers, suppliers, affiliates and riders, and their documents.",
    permissions: ["sellers.view", "sellers.manage", "suppliers.view", "suppliers.manage", "affiliates.view", "riders.view", "riders.manage"] },
  { key: "FINANCE_OFFICER", label: "Finance Officer", help: "Payments, payouts, refunds, withdrawals, earnings, ledger and reconciliation. Not commission rates, escrow or the Ikiguzi wallet.",
    permissions: ["payments.view", "earnings.view", "payouts.view", "payouts.approve", "payouts.reject", "transfers.view", "transfers.manage", "ledger.view", "reconcile.run", "commission.view"] },
  { key: "SUPPORT_AGENT", label: "Customer Support Agent", help: "Support inbox, messages and notifications, with read-only user and order details.",
    permissions: ["support.view", "support.reply", "messages.use", "notifications.send", "users.view", "orders.view"] },
  { key: "TRUST_SAFETY_OFFICER", label: "Trust & Safety Officer", help: "Fraud and risk, trust scores, abuse reports, and blocking users.",
    permissions: ["risk.view", "risk.manage", "users.view", "users.block"] },
  { key: "DISPUTES_RETURNS_OFFICER", label: "Disputes & Returns Officer", help: "Decides disputes and returns, with the order details they need.",
    permissions: ["disputes.view", "disputes.decide", "returns.view", "returns.decide", "orders.view"] },
  { key: "CATALOGUE_MODERATOR", label: "Catalogue Moderator", help: "Products and categories.",
    permissions: ["products.view", "categories.manage"] },
  { key: "MARKETING_MANAGER", label: "Marketing & Advertising Manager", help: "Ads, ad bookings, subscriptions (view) and marketing notifications.",
    permissions: ["ads.view", "ads.manage", "subscriptions.view", "notifications.send"] },
  { key: "ANALYST_AUDITOR", label: "Analyst / Auditor", help: "Read-only: analytics, reports, the audit log and money figures.",
    permissions: ["analytics.view", "audit.view", "payments.view", "earnings.view", "ledger.view"] },
];
const ROLE_KEYS = ROLES.map((r) => r.key);
const roleOf = (key) => ROLES.find((r) => r.key === key);

/** Keeps only real permissions and adds the view permissions they need. */
function normalize(list) {
  const out = new Set();
  const add = (key) => {
    if (!REQUIRES[key] || out.has(key)) return;
    out.add(key);
    REQUIRES[key].forEach(add);
  };
  (Array.isArray(list) ? list : []).forEach(add);
  return KEYS.filter((k) => out.has(k));
}
const presetFor = (roleKey) => normalize(roleOf(roleKey)?.permissions || []);

// ---------------------------------------------------------------------------
// Which permission a request needs
// ---------------------------------------------------------------------------
const any = (...keys) => ({ any: keys });
const all = (...keys) => ({ all: keys });
const READ = new Set(["GET", "HEAD"]);

// [methods, path pattern, need | (body) => need]. First match wins.
// Methods: "*" = every method, "R" = reads (GET/HEAD), "W" = writes.
const RULES = [
  // Own account, own notifications, shopping as a buyer: no admin permission.
  ["*", /^\/api\/(auth|languages|events|cart|payments|webhooks)(\/|$)/, ALWAYS],
  ["POST", /^\/api\/orders\/(checkout|direct-checkout)$/, ALWAYS],
  ["POST", /^\/api\/orders\/[^/]+\/cancel$/, ALWAYS],
  ["POST", /^\/api\/(shipping\/quote|promotions\/validate)$/, ALWAYS],
  ["*", /^\/api\/vendors\/[^/]+\/follow$/, ALWAYS],
  ["W", /^\/api\/reviews\/?$/, ALWAYS],
  ["R", /^\/api\/search(\/|$)/, ALWAYS],
  ["R", /^\/api\/admin\/attention$/, ALWAYS], // the queue only lists what the member may open
  ["*", /^\/api\/uploads\/private\//, any("sellers.view", "suppliers.view")],
  ["POST", /^\/api\/uploads\/documents$/, OWNER_ONLY],
  ["*", /^\/api\/uploads(\/|$)/, ALWAYS],
  ["POST", /^\/api\/notifications\/?$/, "notifications.send"],
  ["GET", /^\/api\/notifications\/?$/, "notifications.send"],
  ["*", /^\/api\/notifications(\/|$)/, ALWAYS],

  // Communication
  ["*", /^\/api\/conversations(\/|$)/, "messages.use"],
  ["GET", /^\/api\/support\/cases/, "support.view"],
  ["W", /^\/api\/support\/cases/, "support.reply"],

  // The admin team itself. The controller adds escalation checks.
  ["*", /^\/api\/admin\/team(\/|$)/, "admins.manage"],
  ["POST", /^\/api\/users\/(admins|[^/]+\/admin-access)$/, OWNER_ONLY],

  // People
  ["GET", /^\/api\/users\/search$/, any("users.view", "risk.manage")],
  ["POST", /^\/api\/users\/couriers$/, "riders.manage"],
  ["GET", /^\/api\/users(\/|$)/, "users.view"],
  ["PATCH", /^\/api\/users\/[^/]+$/, (b) => {
    const needs = [];
    if (b && b.status !== undefined) needs.push("users.block");
    if (b && ["Fullname", "email", "phone", "gender", "role"].some((k) => b[k] !== undefined)) needs.push("users.edit");
    return needs.length ? all(...needs) : "users.edit";
  }],

  // Overview and insight
  ["GET", /^\/api\/admin\/overview$/, "analytics.view"],
  ["GET", /^\/api\/admin\/analytics$/, "analytics.view"],
  ["GET", /^\/api\/reports(\/|$)/, "analytics.view"],
  ["GET", /^\/api\/admin\/(risk|trust)$/, "risk.view"],
  ["GET", /^\/api\/abuse-reports(\/|$)/, "risk.view"],
  ["W", /^\/api\/abuse-reports(\/|$)/, "risk.manage"],

  // Orders and operations
  ["GET", /^\/api\/admin\/orders$/, "orders.view"],
  ["POST", /^\/api\/admin\/orders\/[^/]+\/intervene$/, "orders.intervene"],
  ["GET", /^\/api\/admin\/deliveries$/, "orders.view"],
  ["POST", /^\/api\/admin\/deliveries\/[^/]+\/release$/, "deliveries.manage"],
  ["GET", /^\/api\/orders\/my-orders$/, ALWAYS],
  ["GET", /^\/api\/orders(\/|$)/, "orders.view"],
  ["GET", /^\/api\/wholesale\/admin\/orders$/, "orders.view"],
  ["POST", /^\/api\/wholesale\/(admin\/orders\/[^/]+\/(resolve|restock)|orders\/[^/]+\/(hold-escrow|cancel))$/, "wholesale.manage"],
  ["GET", /^\/api\/quotes\/admin\/requests$/, "orders.view"],
  ["GET", /^\/api\/admin\/products$/, "products.view"],
  ["GET", /^\/api\/reviews\/?$/, "products.view"],
  ["POST", /^\/api\/categories\/?$/, "categories.manage"],
  ["W", /^\/api\/categories\/[^/]+$/, "categories.manage"],
  // Dynamic categories (admin tools): the tree, health check, reorder/revalidate, a category's
  // template editor, its usage and merge. The shop-facing reads (/:id/template, /:id/filters) stay open.
  ["*", /^\/api\/categories\/(admin\/[^/]+|[^/]+\/(template\/(fields|versions)|usage))$/, "categories.manage"],
  ["W", /^\/api\/categories\/[^/]+\/(template|merge)$/, "categories.manage"],

  // Disputes and returns
  ["GET", /^\/api\/disputes\/mine$/, ALWAYS],
  ["GET", /^\/api\/disputes(\/|$)/, "disputes.view"],
  ["POST", /^\/api\/disputes\/[^/]+\/(decide|arbitrate)$/, "disputes.decide"],
  ["GET", /^\/api\/returns\/mine$/, ALWAYS],
  ["GET", /^\/api\/returns(\/|$)/, "returns.view"],
  ["POST", /^\/api\/returns\/[^/]+\/decide$/, "returns.decide"],

  // Onboarding
  ["GET", /^\/api\/admin\/vendors$/, "sellers.view"],
  ["PATCH", /^\/api\/admin\/vendors\/[^/]+\/(verify|status)$/, "sellers.manage"],
  ["GET", /^\/api\/admin\/suppliers$/, "suppliers.view"],
  ["PATCH", /^\/api\/admin\/suppliers\/[^/]+\/(verify|status)$/, "suppliers.manage"],
  ["GET", /^\/api\/admin\/suppliers\/payouts$/, "payouts.view"],
  ["PATCH", /^\/api\/admin\/suppliers\/payouts\/[^/]+$/, (b) => (["REJECTED", "FAILED"].includes(String(b?.status || "").toUpperCase()) ? "payouts.reject" : "payouts.approve")],
  ["GET", /^\/api\/affiliates\/admin\/payouts$/, "transfers.view"],
  ["POST", /^\/api\/affiliates\/payouts\/[^/]+\/process$/, "transfers.manage"],
  ["GET", /^\/api\/affiliates\/?$/, "affiliates.view"],
  ["GET", /^\/api\/admin\/riders$/, "riders.view"],
  ["PATCH", /^\/api\/admin\/riders\/[^/]+$/, "riders.manage"],

  // Finance
  ["GET", /^\/api\/admin\/payments$/, "payments.view"],
  ["GET", /^\/api\/admin\/earnings$/, "earnings.view"],
  ["GET", /^\/api\/admin\/payouts\/(balance|history)$/, "earnings.view"],
  ["POST", /^\/api\/admin\/payouts\/request$/, "wallet.manage"],
  ["GET", /^\/api\/admin\/vendor-payouts$/, "payouts.view"],
  ["POST", /^\/api\/admin\/vendor-payouts\/[^/]+\/(approve|mark-paid)$/, "payouts.approve"],
  ["POST", /^\/api\/admin\/vendor-payouts\/[^/]+\/reject$/, "payouts.reject"],
  ["GET", /^\/api\/admin\/disbursements$/, "transfers.view"],
  ["POST", /^\/api\/admin\/disbursements\/[^/]+\/(done|retry)$/, "transfers.manage"],
  ["GET", /^\/api\/admin\/ledger$/, "ledger.view"],
  ["*", /^\/api\/admin\/settlements\/[^/]+\/(hold|release)$/, "escrow.manage"],
  ["POST", /^\/api\/admin\/reconcile$/, "reconcile.run"],
  ["GET", /^\/api\/admin\/commission(s|-settings)(\/|$)/, "commission.view"],
  ["W", /^\/api\/admin\/commission(s|-settings)(\/|$)/, "commission.manage"],

  // Growth
  ["GET", /^\/api\/ad-bookings\/admin$/, "ads.view"],
  ["POST", /^\/api\/ad-bookings\/[^/]+\/(approve|reject|deactivate|reactivate|remove)$/, "ads.manage"],
  ["GET", /^\/api\/admin\/advertisements$/, "ads.view"],
  ["PATCH", /^\/api\/admin\/advertisements\/[^/]+\/status$/, "ads.manage"],
  ["GET", /^\/api\/admin\/(subscriptions|buyer-subscriptions)$/, "subscriptions.view"],
  ["PATCH", /^\/api\/admin\/subscriptions\/[^/]+\/status$/, "subscriptions.manage"],

  // Platform
  ["GET", /^\/api\/admin\/(platform|operations-settings|translations)$/, "settings.view"],
  ["W", /^\/api\/admin\/(operations-settings|translations)$/, "settings.manage"],
  ["GET", /^\/api\/admin\/audit-logs$/, "audit.view"],
];

// Routes a restricted admin must NOT fall back to the generic rule on: anything
// under /api/admin that is not listed above is for full super admins only.
const normalizePath = (p) => (String(p || "").split("?")[0].replace(/\/+$/, "") || "/");

/** The rule for a request, or null when only the default applies. */
function explicitRule(method, path, body) {
  const m = String(method || "GET").toUpperCase();
  const p = normalizePath(path);
  for (const [methods, re, need] of RULES) {
    const methodOk = methods === "*" || (methods === "R" ? READ.has(m) : methods === "W" ? !READ.has(m) : methods === m || (methods === "GET" && m === "HEAD"));
    if (methodOk && re.test(p)) return typeof need === "function" ? need(body || {}) : need;
  }
  return null;
}

/**
 * What a restricted admin needs for this request: a permission key, {any},
 * {all}, ALWAYS or OWNER_ONLY. Unlisted admin routes and unlisted writes are
 * OWNER_ONLY (safe by default); unlisted reads are public/own data.
 */
function requiredPermission(method, path, body) {
  const rule = explicitRule(method, path, body);
  if (rule) return rule;
  if (/^\/api\/admin(\/|$)/.test(normalizePath(path))) return OWNER_ONLY;
  return READ.has(String(method).toUpperCase()) ? ALWAYS : OWNER_ONLY;
}

/** access: { full, permissions: string[] } */
function allowed(required, access) {
  if (access?.full) return true;
  if (required === ALWAYS) return true;
  if (required === OWNER_ONLY || !required) return false;
  const have = new Set(access?.permissions || []);
  if (typeof required === "string") return have.has(required);
  if (required.all) return required.all.every((k) => have.has(k));
  if (required.any) return required.any.some((k) => have.has(k));
  return false;
}

function deniedMessage(required) {
  if (required === OWNER_ONLY) return "Only a Super Admin can do this.";
  const first = typeof required === "string" ? required : (required?.all || required?.any || [])[0];
  return `Your admin role doesn't include "${LABEL[first] || "this area"}". Ask a Super Admin for access.`;
}

/** Access of an account: full (no restriction row, or the Super Admin role) or the saved permissions. */
function accessOf(member) {
  if (!member || member.roleKey === SUPER_ADMIN) return { full: true, permissions: KEYS, roleKey: SUPER_ADMIN, roleName: roleOf(SUPER_ADMIN).label };
  const perms = Array.isArray(member.permissions) ? member.permissions : [];
  return {
    full: false,
    permissions: normalize(perms),
    roleKey: member.roleKey,
    roleName: member.roleKey === CUSTOM ? (member.roleName || "Custom role") : (roleOf(member.roleKey)?.label || member.roleName || member.roleKey),
  };
}

module.exports = {
  ALWAYS, OWNER_ONLY, GROUPS, PERMISSIONS, KEYS, LABEL, ROLES, ROLE_KEYS, SUPER_ADMIN, CUSTOM,
  roleOf, normalize, presetFor, explicitRule, requiredPermission, allowed, deniedMessage, accessOf,
};
