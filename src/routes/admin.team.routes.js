// Mounted at /api/admin/team · the administrator team.
// protect() already requires the "Manage the admin team" permission for every
// request under this path (services/adminAccess.service.js); the controller adds
// the escalation rules (nobody edits themselves, only Super Admins grant Super Admin…).
const express = require("express");
const { protect, authorize } = require("../middleware/auth.middleware");
const team = require("../controllers/admin.team.controller");

const router = express.Router();
router.use(protect, authorize("super_admin"));

router.get("/", team.list);
router.get("/activity", team.activity);
router.post("/", team.create);
router.put("/:id", team.update);
router.post("/:id/status", team.setStatus);
router.post("/:id/access", team.setAccess);

module.exports = router;
