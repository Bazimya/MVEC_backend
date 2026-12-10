const jwt = require("jsonwebtoken");
const Category = require("../models/Category");
const Product = require("../models/Product");
const User = require("../models/User");


// ─── OPTIONAL REQUESTER RESOLUTION ─────────────────────────────────────────
// GET /api/categories is a public route, but the dashboard still sends its
// Bearer token. We resolve the caller on a best-effort basis (never failing the
// request) so we can also return per-vendor product counts.
const resolveRequester = async (req) => {
  try {
    const header = req.headers.authorization || "";
    if (!header.startsWith("Bearer ")) return null;
    const token = header.split(" ")[1];
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    return await User.findById(decoded.userId || decoded.id).select("_id role").lean();
  } catch (error) {
    return null;
  }
};

// ─── PRODUCT COUNTS ─────────────────────────────────────────────────────────
// Returns each category as a plain object enriched with:
//   productCount   - live (ACTIVE) marketplace products in this category
//   myProductCount - all of the requesting vendor's products (when identified)
// Plain finds + counting in JS so it runs the same on MongoDB and MySQL.
const attachProductCounts = async (categories, requester) => {
  const rows = categories.map((cat) => (cat.toJSON ? cat.toJSON() : { ...cat }));
  if (!rows.length) return rows;
  const ids = rows.map((cat) => cat._id);
  const tally = (list) => list.reduce((m, p) => m.set(String(p.category), (m.get(String(p.category)) || 0) + 1), new Map());

  const live = tally(await Product.find({ category: { $in: ids }, status: "ACTIVE" }).select("category").lean());
  const mine = requester?._id
    ? tally(await Product.find({ category: { $in: ids }, vendor: requester._id }).select("category").lean())
    : null;

  return rows.map((cat) => ({
    ...cat,
    productCount: live.get(String(cat._id)) || 0,
    ...(mine ? { myProductCount: mine.get(String(cat._id)) || 0 } : {}),
  }));
};

// Creating, editing, moving and merging categories: services/category.service.js
// (routes/category.routes.js). Sellers ask for one: services/categoryRequest.service.js.

// ─── GET ALL CATEGORIES (flat, optionally nested tree) ────────────────────
// @route   GET /api/categories?tree=true&withCounts=true
// withCounts adds productCount (active marketplace products) to each category.
exports.getCategories = async (req, res) => {
  try {
    const requester = await resolveRequester(req);
    const categories = await Category.find({ active: true }).sort({ sortOrder: 1, name: 1 });
    const withCounts = await attachProductCounts(categories, requester);

    if (req.query.tree === "true") {
      const byId = {};
      withCounts.forEach((cat) => {
        byId[cat._id] = { ...cat, children: [] };
      });

      const tree = [];
      withCounts.forEach((cat) => {
        if (cat.parentId) {
          byId[cat.parentId]?.children.push(byId[cat._id]);
        } else {
          tree.push(byId[cat._id]);
        }
      });

      // totalCount: live products here and in every subcategory (for navigation).
      const total = (n) => { n.totalCount = (n.productCount || 0) + n.children.reduce((sum, c) => sum + total(c), 0); return n.totalCount; };
      tree.forEach(total);
      return res.status(200).json({ categories: tree });
    }

    return res.status(200).json({ categories: withCounts });
  } catch (error) {
    console.error("Error fetching categories:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

// ─── GET SINGLE CATEGORY BY SLUG ───────────────────────────────────────────
// @route   GET /api/categories/:slug
exports.getCategoryBySlug = async (req, res) => {
  try {
    const category = await Category.findOne({ slug: req.params.slug, active: true });
    if (!category) {
      return res.status(404).json({ message: "Category not found" });
    }

    const subcategories = await Category.find({ parentId: category._id, active: true });

    return res.status(200).json({ category, subcategories });
  } catch (error) {
    console.error("Error fetching category:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

// ─── DELETE (SOFT) CATEGORY ─────────────────────────────────────────────────
// @route   DELETE /api/admin/categories/:id
exports.deleteCategory = async (req, res) => {
  try {
    const { id } = req.params;

    const category = await Category.findById(id);
    if (!category) {
      return res.status(404).json({ message: "Category not found" });
    }

    // Check for active subcategories
    const subcatCount = await Category.countDocuments({ parentId: id, active: true });
    if (subcatCount > 0) {
      return res.status(409).json({
        message: "Cannot delete category: Please remove or reassign its subcategories first.",
      });
    }

    // Check for attached products
    const productCount = await Product.countDocuments({ category: id });
    if (productCount > 0) {
      return res.status(409).json({
        message: "Cannot delete category: Please reassign or delete all products in this category first.",
      });
    }

    // Safe deletion / soft delete
    category.active = false;
    await category.save();

    return res.status(200).json({ message: "Category disabled", category });
  } catch (error) {
    console.error("Error deleting category:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};