const SupplierTeamMember = require("../models/SupplierTeamMember");
const Supplier = require("../models/Supplier");
const supplierAccess = require("../services/supplierAccess.service");

// Supplier team members may only do what their access allows (their own list,
// or their role's preset: services/supplierAccess.service.js). The supplier
// account owner always passes. `capability` is a key or an array (any of).
// Used on every supplier write, and on the reads that expose money or the team.
exports.checkSupplierPermission = (capability) => {
  const needed = Array.isArray(capability) ? capability : [capability];
  return async (req, res, next) => {
    try {
      if (!req.user || req.user.role !== "supplier") return next();

      const ownedProfile = await Supplier.findOne({ user: req.user._id }).select("_id");
      if (ownedProfile) return next(); // the supplier account owner

      const membership = req.supplierMember || await SupplierTeamMember.findOne({
        $or: [{ user: req.user._id }, { user_id: req.user._id }],
        status: "ACTIVE",
      });
      if (!membership || membership.status !== "ACTIVE") {
        return res.status(403).json({ message: "Access denied: you are not an active member of this supplier team." });
      }

      const mine = supplierAccess.permissionsOf(membership);
      if (!needed.some((key) => mine.includes(key))) {
        const label = Object.fromEntries(supplierAccess.PERMISSIONS)[needed[0]] || "this area";
        return res.status(403).json({
          message: `Your team access doesn't include ${label}. Ask the supplier account owner.`,
          code: "STAFF_PERMISSION",
        });
      }

      req.supplierMember = membership;
      req.supplierTeamRole = membership.role;
      return next();
    } catch (error) {
      return res.status(500).json({ message: error.message });
    }
  };
};
