// Supplier team access: the supplier counterpart of staffAccess.service (vendor
// staff). Supplier staff keep their own login (req.user stays the staff member)
// and supplier controllers resolve the supplier through the membership, so the
// two systems share the idea but not the data: a supplier permission never
// opens a vendor route and the other way round.

const PERMISSIONS = [
  ["catalog", "Catalog & products (add, edit, publish)"],
  ["inventory", "Inventory & stock"],
  ["supply", "Wholesale orders, quotes & returns"],
  ["finance", "Payouts, finance & subscription"],
  ["analytics", "Insights & reports"],
  ["profile", "Stores & account settings"],
  ["team", "Team (view and manage other staff)"],
];
const KEYS = PERMISSIONS.map(([k]) => k);

// What each role starts with. A member's own `permissions` (set by the owner)
// replaces the preset; members without one (older rows) use their role's preset.
const ROLE_PRESETS = {
  OPERATIONS: ["catalog", "inventory", "supply", "analytics"],
  WAREHOUSE: ["inventory", "supply"],
  FULFILMENT: ["supply"],
  FINANCE: ["finance", "analytics"],
  VIEWER: [],
};
const ROLES = Object.keys(ROLE_PRESETS);

const ROLE_LABEL = {
  OPERATIONS: "Operations manager",
  WAREHOUSE: "Warehouse staff",
  FULFILMENT: "Fulfilment staff",
  FINANCE: "Finance manager",
  VIEWER: "Viewer",
};

/** Keep only known keys, once each, in the catalogue order. */
const clean = (list) => KEYS.filter((k) => (list || []).includes(k));

/** The access a member has: their own list, or their role's preset. */
function permissionsOf(member) {
  if (!member) return [];
  const own = member.permissions;
  if (Array.isArray(own)) return clean(own);
  return clean(ROLE_PRESETS[member.role] || []);
}

/**
 * Access requested for a member: an array of keys, or a { key: boolean } map
 * (what the Team page sends). Missing means the role's preset.
 */
function normalize(role, requested) {
  if (Array.isArray(requested)) return clean(requested);
  if (requested && typeof requested === "object") return clean(Object.keys(requested).filter((k) => requested[k] === true));
  return clean(ROLE_PRESETS[role] || []);
}

const asMap = (list) => Object.fromEntries(KEYS.map((k) => [k, list.includes(k)]));
const sameAsPreset = (role, list) => {
  const preset = clean(ROLE_PRESETS[role] || []);
  return preset.length === list.length && preset.every((k) => list.includes(k));
};

// Short description of a staff member's change, for the activity log. Team
// changes are logged by the team controller itself (with who and what), so
// they return null here.
const ACTIONS = [
  [/^(POST|PATCH|PUT|DELETE) \/api\/suppliers\/me\/team/, null],
  [/^POST \/api\/suppliers\/me\/products\/?$/, "Added a product"],
  [/^PATCH \/api\/suppliers\/me\/products\/[^/]+\/stock$/, "Adjusted stock"],
  [/^PUT \/api\/suppliers\/me\/products\/[^/]+$/, "Edited a product"],
  [/^DELETE \/api\/suppliers\/me\/products\/[^/]+$/, "Deleted a product"],
  [/^POST \/api\/suppliers\/me\/products\/[^/]+\/publish$/, "Published a product to the marketplace"],
  [/^POST \/api\/suppliers\/me\/products\/[^/]+\/unpublish$/, "Removed a product from the marketplace"],
  [/^POST \/api\/suppliers\/me\/products\/[^/]+\/listing-stock$/, "Moved stock to a marketplace listing"],
  [/^POST \/api\/suppliers\/me\/products\/move-store$/, "Moved products to another store"],
  [/^POST \/api\/suppliers\/me\/stores/, "Added a store"],
  [/^(PUT|PATCH) \/api\/suppliers\/me\/stores/, "Changed store details"],
  [/^DELETE \/api\/suppliers\/me\/stores/, "Deleted a store"],
  [/^POST \/api\/suppliers\/me\/finance\/payouts$/, "Requested a payout"],
  [/^POST \/api\/suppliers\/me\/subscription$/, "Changed the subscription"],
  [/^PATCH \/api\/suppliers\/me\/profile$/, "Changed the supplier profile"],
  [/^(PATCH|POST) \/api\/wholesale\/orders\/[^/]+\/cancel$/, "Cancelled a wholesale order"],
  [/\/api\/wholesale\/orders/, "Updated a wholesale order"],
  [/\/api\/quotes/, "Answered a quote request"],
  [/^(PATCH|POST) \/api\/orders\//, "Updated a marketplace order"],
  [/\/api\/returns/, "Handled a return"],
];
function describe(method, url) {
  const path = url.split("?")[0];
  const hit = ACTIONS.find(([re]) => re.test(`${method} ${path}`));
  if (hit && hit[1] === null) return null;
  return hit?.[1] || `${method} ${path.replace(/^\/api/, "")}`;
}

module.exports = { PERMISSIONS, KEYS, ROLE_PRESETS, ROLES, ROLE_LABEL, permissionsOf, normalize, asMap, sameAsPreset, describe };
