// The attribute library, category requests and seller collections
// (services/attribute, categoryRequest, collection). Categories and their
// templates are in category.routes.js.
const express = require("express");
const attributes = require("../services/attribute.service");
const requests = require("../services/categoryRequest.service");
const collections = require("../services/collection.service");
const { protect, authorize } = require("../middleware/auth.middleware");
const { checkStaffPermission } = require("../middleware/staff.middleware");

const run = (fn, status = 200) => async (req, res) => {
  try {
    return res.status(status).json(await fn(req));
  } catch (error) {
    if (!error.statusCode) console.error("Catalog:", error);
    const { statusCode, message, categoryId, requestId } = error;
    return res.status(statusCode || 500).json({ message: statusCode ? message : "Something went wrong. Please try again.", ...(categoryId !== undefined ? { categoryId } : {}), ...(requestId ? { requestId } : {}) });
  }
};
const admin = [protect, authorize("super_admin")];
const seller = [protect, authorize("vendor", "supplier"), (req, res, next) => (req.user.role === "vendor" ? checkStaffPermission("canManageProducts")(req, res, next) : next())];
const ownerId = (req) => req.vendorId || req.user._id || req.user.id;

// ─── Attributes (/api/attributes) ───────────────────────────────────────────
const attributeRouter = express.Router();
attributeRouter.get("/", protect, run(async (req) => ({ attributes: await attributes.all(req.query) })));
attributeRouter.get("/:id/usage", admin, run((req) => attributes.usage(req.params.id)));
attributeRouter.post("/", admin, run(async (req) => ({ attribute: await attributes.create(req.body || {}) }), 201));
attributeRouter.patch("/:id", admin, run(async (req) => ({ attribute: await attributes.update(req.params.id, req.body || {}) })));
attributeRouter.delete("/:id", admin, run((req) => attributes.remove(req.params.id)));

// ─── Category requests (/api/category-requests) ─────────────────────────────
const requestRouter = express.Router();
requestRouter.post("/", ...seller, run(async (req) => ({ request: await requests.create(req.user, req.body || {}) }), 201));
requestRouter.get("/mine", ...seller, run(async (req) => ({ requests: await requests.mine(req.user) })));
requestRouter.get("/", admin, run(async (req) => ({ requests: await requests.forAdmin(req.query) })));
requestRouter.post("/:id/review", admin, run((req) => requests.review(req.user, req.params.id, req.body || {})));

// ─── Seller collections (/api/collections) ──────────────────────────────────
const collectionRouter = express.Router();
collectionRouter.get("/store/:vendorId", run(async (req) => ({ collections: await collections.forStore(req.params.vendorId) })));
collectionRouter.get("/mine", ...seller, run(async (req) => ({ collections: await collections.mine(ownerId(req)) })));
collectionRouter.post("/", ...seller, run(async (req) => ({ collection: await collections.create(ownerId(req), req.body || {}) }), 201));
collectionRouter.patch("/:id", ...seller, run(async (req) => ({ collection: await collections.update(ownerId(req), req.params.id, req.body || {}) })));
collectionRouter.delete("/:id", ...seller, run((req) => collections.remove(ownerId(req), req.params.id)));

module.exports = { attributeRouter, requestRouter, collectionRouter };
