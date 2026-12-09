const express = require("express");
const router = express.Router();
const supplier = require("../controllers/supplier.controller");
const dashboard = require("../controllers/supplier.dashboard.controller");
const { protect, authorize, requireOnboarded } = require("../middleware/auth.middleware");
const { checkSupplierPermission } = require("../middleware/supplierTeam.middleware");
// Team members act for their supplier: req.supplierUserId is always the owner's account.
const resolveSupplierOwner = async (req, res, next) => {
  try {
    const owner = await require("../utils/accountOwner.util").supplierOwnerOf(req.user);
    req.supplierUserId = owner ? owner.userId : String(req.user._id);
    return next();
  } catch (error) {
    return next(error);
  }
};
const requireSupplier = [protect, authorize("supplier"), resolveSupplierOwner];

// ─── PUBLIC ROUTES ──────────────────────────────────────────────────────────
router.get("/", supplier.getSuppliers);                    // GET /api/suppliers?q=&location=&page=

// ─── PRIVATE: SUPPLIER'S OWN WHOLESALE CATALOG ──────────────────────────────
// NOTE: /me/* must be registered ahead of /:idOrSlug and /:id/products so that
// "me" is interpreted as a self-reference instead of a supplier id.
// Mutating routes are guarded by the caller's team access (their own list, or
// their role's preset): team members only get what it allows, the owner always passes.
router.get("/me/products", protect, authorize("supplier"), supplier.getMyWholesaleProducts);
// Plans (Free / Premium), shared with sellers. Closed until an admin opens them.
router.get("/me/subscription", protect, authorize("supplier"), require("../controllers/monetization.controller").getVendorSubscription);
router.post("/me/subscription", protect, authorize("supplier"), checkSupplierPermission("finance"), require("../controllers/monetization.controller").upgradeVendorSubscription);
router.post("/me/products", protect, authorize("supplier"), requireOnboarded, checkSupplierPermission("catalog"), supplier.createWholesaleProduct);
router.put("/me/products/:productId", protect, authorize("supplier"), requireOnboarded, checkSupplierPermission("catalog"), supplier.updateWholesaleProduct);
router.delete("/me/products/:productId", protect, authorize("supplier"), requireOnboarded, checkSupplierPermission("catalog"), supplier.deleteWholesaleProduct);
router.patch("/me/products/:productId/stock", protect, authorize("supplier"), requireOnboarded, checkSupplierPermission("inventory"), supplier.adjustWholesaleStock);
router.get("/me/stock-movements", protect, authorize("supplier"), supplier.listWholesaleStockMovements);
router.post("/me/products/:productId/publish", protect, authorize("supplier"), requireOnboarded, checkSupplierPermission("catalog"), supplier.publishToMarketplace);
router.post("/me/products/:productId/listing-stock", protect, authorize("supplier"), requireOnboarded, checkSupplierPermission("catalog"), supplier.moveListingStock);
router.post("/me/products/:productId/unpublish", protect, authorize("supplier"), requireOnboarded, checkSupplierPermission("catalog"), supplier.unpublishFromMarketplace);
router.post("/me/products/move-store", protect, authorize("supplier"), requireOnboarded, checkSupplierPermission("inventory"), supplier.moveProductsToStore);

// Supplier stores (warehouses, depots, branches), managed like vendor stores.
router.get("/me/stores", protect, authorize("supplier"), supplier.listMyStores);
router.post("/me/stores", protect, authorize("supplier"), requireOnboarded, checkSupplierPermission("profile"), supplier.createMyStore);
router.put("/me/stores/:storeId", protect, authorize("supplier"), requireOnboarded, checkSupplierPermission("profile"), supplier.updateMyStore);
router.patch("/me/stores/:storeId/primary", protect, authorize("supplier"), requireOnboarded, checkSupplierPermission("profile"), supplier.setMyPrimaryStore);
router.delete("/me/stores/:storeId", protect, authorize("supplier"), requireOnboarded, checkSupplierPermission("profile"), supplier.deleteMyStore);

// Supplier dashboard: finance, analytics, operations, reviews and roster.
router.get("/me/finance/summary", ...requireSupplier, dashboard.getFinanceSummary);
// The overview's totals stay open to the whole team; the money detail needs finance access.
router.get("/me/finance/ledger", ...requireSupplier, checkSupplierPermission("finance"), dashboard.getFinanceLedger);
router.get("/me/finance/payouts", ...requireSupplier, checkSupplierPermission("finance"), dashboard.getPayouts);
router.post("/me/finance/payouts", ...requireSupplier, checkSupplierPermission("finance"), dashboard.requestPayout);
router.get("/me/finance/analytics", ...requireSupplier, checkSupplierPermission(["analytics", "finance"]), require("../services/plans.service").requireFeature("growthInsights"), dashboard.getAnalytics);

router.get("/me/deliveries", ...requireSupplier, dashboard.getDeliveries);
router.get("/me/settlements", ...requireSupplier, dashboard.getSettlements);
router.get("/me/delivery/summary", ...requireSupplier, dashboard.getDeliverySummary);


// Team / Staff: the owner, or a team member with "team" access (reads included:
// the roster shows contact details and the activity log).
const teamAccess = [...requireSupplier, checkSupplierPermission("team")];
router.get("/me/team", ...teamAccess, dashboard.getTeam);
router.get("/me/team/summary", ...teamAccess, dashboard.getTeamSummary);
router.get("/me/team/activity", ...teamAccess, dashboard.getTeamActivity);
router.post("/me/team", ...teamAccess, dashboard.addTeamMember);
router.post("/me/team/:memberId/password", ...teamAccess, dashboard.resetTeamPassword);
router.patch("/me/team/:memberId", ...teamAccess, dashboard.updateTeamMember);
router.delete("/me/team/:memberId", ...teamAccess, dashboard.removeTeamMember);

router.get("/me/reviews", ...requireSupplier, dashboard.getReviews);

// Vendors may review a supplier after completing a wholesale order.
router.post("/:supplierId/reviews", protect, authorize("vendor"), dashboard.createSupplierReview);

// ─── PRIVATE: SUPPLIER'S OWN PROFILE ────────────────────────────────────────
router.post("/onboard", protect, authorize("supplier"), supplier.onboardSupplier);
router.get("/me/profile", protect, authorize("supplier"), supplier.getMyProfile);
router.patch("/me/profile", protect, authorize("supplier"), checkSupplierPermission("profile"), supplier.updateMyProfile);

router.get("/:idOrSlug", supplier.getSupplierByIdOrSlug);  // GET /api/suppliers/:idOrSlug
router.get("/:id/products", supplier.getSupplierProducts); // GET /api/suppliers/:id/products

module.exports = router;
