// Marketplace categories and their specification templates.
//   Public:  the tree, search, one category, its resolved template.
//   Sellers: POST / asks Ikiguzi for a category (a category request);
//            sellers never create public categories.
//   Admins:  everything else (create, edit, move, reorder, merge, templates,
//            usage, data health).
const express = require("express");
const router = express.Router();
const category = require("../controllers/category.controller");
const categories = require("../services/category.service");
const templates = require("../services/template.service");
const requests = require("../services/categoryRequest.service");
const Category = require("../models/Category");
const orm = require("../database/orm");
const { protect, authorize } = require("../middleware/auth.middleware");
const { checkStaffPermission } = require("../middleware/staff.middleware");

const run = (fn, status = 200) => async (req, res) => {
  try {
    return res.status(status).json(await fn(req));
  } catch (error) {
    if (!error.statusCode) console.error("Categories:", error);
    const { statusCode, message, errors, categoryId, requestId } = error;
    return res.status(statusCode || 500).json({ message: statusCode ? message : "Something went wrong with the categories. Please try again.", ...(errors ? { errors } : {}), ...(categoryId !== undefined ? { categoryId } : {}), ...(requestId ? { requestId } : {}) });
  }
};
const admin = [protect, authorize("super_admin")];

/** An id or a slug. */
async function idOf(value) {
  if (orm.isValidObjectId(value)) return value;
  const found = await Category.findOne({ slug: value }).select("_id").lean();
  if (!found) throw Object.assign(new Error("Category not found."), { statusCode: 404 });
  return String(found._id);
}

// ─── Public ──────────────────────────────────────────────────────────────────
router.get("/", category.getCategories); // ?tree=true
router.get("/search", run(async (req) => ({ categories: await categories.search(req.query.q) })));

// ─── Admin: the whole tree, data health ──────────────────────────────────────
router.get("/admin/tree", admin, run(async () => ({ categories: await categories.adminTree() })));
router.get("/admin/health", admin, run(() => categories.health()));
router.post("/admin/revalidate", admin, run(() => categories.revalidateAll()));
router.post("/admin/reorder", admin, run((req) => categories.reorder(req.body?.items)));

// ─── Templates ───────────────────────────────────────────────────────────────
router.get("/:id/filters", run((req) => require("../services/browse.service").filters(req.params.id)));
router.get("/:id/template", run(async (req) => templates.resolve(await idOf(req.params.id))));
router.get("/:id/template/fields", admin, run(async (req) => {
  const id = await idOf(req.params.id);
  return { fields: await templates.ownFields(id), resolved: await templates.resolve(id) };
}));
router.put("/:id/template", admin, run(async (req) => templates.setFields(await idOf(req.params.id), req.body?.fields, { user: req.user, note: req.body?.note })));
router.get("/:id/template/versions", admin, run(async (req) => ({ versions: await templates.versions(await idOf(req.params.id)) })));
router.get("/:id/usage", admin, run(async (req) => categories.usage(await idOf(req.params.id))));
router.post("/:id/merge", admin, run(async (req) => categories.merge(await idOf(req.params.id), req.body?.targetId)));

router.get("/:slug", category.getCategoryBySlug);

// ─── Create: admins create; sellers and suppliers ask ────────────────────────
const sellerStaffCheck = checkStaffPermission("canManageProducts");
router.post("/", protect, authorize("vendor", "super_admin", "supplier"),
  (req, res, next) => (req.user.role === "vendor" ? sellerStaffCheck(req, res, next) : next()),
  (req, res, next) => (req.user.role === "super_admin" ? next() : run(async (r) => ({
    requested: true,
    message: "Request sent. Ikiguzi will review it and tell you when you can use it; meanwhile choose the closest category.",
    request: await requests.create(r.user, r.body || {}),
  }), 202)(req, res)),
  run(async (req) => ({ message: "Category created", category: await categories.create(req.body || {}) }), 201));

// ─── Admin: edit, move, switch off ───────────────────────────────────────────
router.patch("/:id", admin, run(async (req) => ({ message: "Category updated", category: await categories.update(req.params.id, req.body || {}) })));
router.delete("/:id", admin, category.deleteCategory);

module.exports = router;
