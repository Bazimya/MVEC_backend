const Product = require("../models/Product");
const ProductVariant = require("../models/ProductVariant");
const Category = require("../models/Category");
const orm = require("../database/orm");
const { resolveOwnedStore } = require("../utils/vendorStore.util");
const listingApproval = require("../services/listingApproval.service");
const variants = require("../services/variant.service");
const templates = require("../services/template.service");
const specService = require("../services/productSpec.service");
const browse = require("../services/browse.service");
const ratings = require("../services/rating.service");
const badges = require("../services/badge.service");

const { dealView } = require("../utils/pricing.util");
/** A product as JSON, with its flash deal as buyers see it now (`deal`, or null). */
const plain = (doc) => {
  const out = doc && doc.toJSON ? doc.toJSON() : { ...doc };
  out.deal = dealView(out);
  // Sold by a supplier: buyers see a "Supplier · buys in bulk welcome" flag.
  out.bulkSeller = out.vendor?.role === "supplier";
  return out;
};

/**
 * Checks a flash deal in a create/update payload: a price below the regular
 * price, a start before the end, at most 14 days, and a whole number of units.
 * `dealPrice: null` ends a deal.
 */
function checkDeal(payload, current = {}) {
  if (!["dealPrice", "dealStartsAt", "dealEndsAt", "dealQuantity"].some((k) => payload[k] !== undefined)) return null;
  if (payload.dealPrice === null || payload.dealPrice === "") {
    Object.assign(payload, { dealPrice: null, dealStartsAt: null, dealEndsAt: null, dealQuantity: null, dealSold: 0 });
    return null;
  }
  const price = Number(payload.price ?? current.price);
  const deal = Number(payload.dealPrice ?? current.dealPrice);
  const starts = new Date(payload.dealStartsAt ?? current.dealStartsAt ?? Date.now());
  const ends = new Date(payload.dealEndsAt ?? current.dealEndsAt);
  if (!(deal > 0) || !(deal < price)) return "The deal price must be lower than the regular price.";
  if (Number.isNaN(starts.getTime()) || Number.isNaN(ends.getTime()) || ends <= starts) return "Choose when the deal starts and ends; the end must come after the start.";
  if (ends - starts > 14 * 24 * 3600 * 1000) return "A deal can run for at most 14 days.";
  if (ends <= new Date()) return "The deal's end time has already passed.";
  const cap = payload.dealQuantity === undefined ? current.dealQuantity : payload.dealQuantity;
  if (cap !== null && cap !== undefined && cap !== "" && (!Number.isInteger(Number(cap)) || Number(cap) < 1)) return "Deal units must be a whole number of 1 or more, or empty for no limit.";
  Object.assign(payload, { dealPrice: deal, dealStartsAt: starts, dealEndsAt: ends, dealQuantity: cap === "" || cap === undefined ? null : cap === null ? null : Number(cap) });
  // A new deal (new start) counts its units from zero.
  if (payload.dealStartsAt && String(new Date(current.dealStartsAt || 0).getTime()) !== String(starts.getTime())) payload.dealSold = 0;
  return null;
}

const WAITING_NOTE = "Buyers will see it once Ikiguzi approves your store.";

// http(s)://<host>/uploads/<file> — the upload route used to return an absolute
// URL built from the request host, so the host that happened to serve the
// upload (localhost, a LAN IP, a tunnel domain) got baked into the database
// and broke the image as soon as the storefront was opened from elsewhere.
const UPLOAD_URL = /^https?:\/\/([^/:]+)(?::(\d+))?(\/uploads\/[^?#\s]+)$/i;

// Store image references as host-agnostic root-relative paths (/uploads/x.jpg).
// The frontend prepends its configured API origin when rendering, so the same
// record works from localhost, a LAN IP or production.
const toStoredUploadPath = (value, req) => {
  if (typeof value !== "string") return value;
  const match = UPLOAD_URL.exec(value.trim());
  if (!match) return value;
  const host = match[1].toLowerCase();
  const origin = `${host}${match[2] ? `:${match[2]}` : ""}`;
  const requestHost = String((req && req.get && req.get("host")) || "").toLowerCase();
  const isSelf =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "0.0.0.0" ||
    (requestHost && origin === requestHost);
  return isSelf ? match[3] : value;
};

// Validates the store a product is listed under. "" / null = primary store.
// Returns { store } (null for primary) or { error }.
const checkProductStore = async (vendorId, storeId) => {
  if (storeId === undefined) return {};
  if (storeId === null || storeId === "") return { store: null };
  const store = await resolveOwnedStore(vendorId, storeId);
  return store ? { store: store._id } : { error: "Select one of your own stores." };
};

const normalizeProductPayload = (body = {}, req = null) => {
  const normalized = { ...body };
  const category = body.category ?? body.categoryId;
  if (category !== undefined) normalized.category = category;
  // storeId wins; a populated store object (sent back by edit forms) is reduced to its id.
  const rawStore = body.storeId !== undefined ? body.storeId : body.store;
  const store = rawStore && typeof rawStore === "object" ? rawStore._id ?? null : rawStore;
  if (store !== undefined) normalized.store = store;

  const media = { ...(body.media || {}) };
  if (body.mainImage !== undefined) media.mainImage = body.mainImage;
  if (body.gallery !== undefined) media.gallery = body.gallery;
  if (media.mainImage !== undefined) media.mainImage = toStoredUploadPath(media.mainImage, req);
  if (Array.isArray(media.gallery)) media.gallery = media.gallery.map((url) => toStoredUploadPath(url, req));
  if (Array.isArray(media.thumbnails)) media.thumbnails = media.thumbnails.map((url) => toStoredUploadPath(url, req));
  if (Object.keys(media).length) normalized.media = media;

  const attributes = { ...(body.attributes || {}) };
  for (const key of ["color", "size", "material", "weight", "capacity", "model"]) {
    if (body[key] !== undefined) attributes[key] = body[key];
  }
  if (Object.keys(attributes).length) normalized.attributes = attributes;

  // Specifications go through applySpecs; the review flag and version are the server's.
  for (const key of ["categoryId", "storeId", "mainImage", "gallery", "color", "size", "material", "weight", "capacity", "model", "specs", "specsReview", "templateVersion"]) {
    delete normalized[key];
  }
  return normalized;
};

/** Refuses a category a product can't be put in: missing, switched off or merged away. */
const checkCategory = async (categoryId) => {
  if (!orm.Types.ObjectId.isValid(categoryId)) return "Select a valid category from the category list.";
  const category = await Category.findById(categoryId).select("name active mergedIntoId").lean();
  if (!category) return "The selected category no longer exists. Refresh the category list and try again.";
  if (!category.active) {
    const next = category.mergedIntoId ? await Category.findById(category.mergedIntoId).select("name").lean() : null;
    return next ? `${category.name} is now part of ${next.name}. Choose ${next.name}.` : `${category.name} is switched off. Choose another category.`;
  }
  return null;
};

/**
 * Specifications from the category's template (services/productSpec.service).
 *   - `specs` sent: checked in full, required fields included (400 otherwise).
 *   - Not sent (older apps), on a new product or a category change: values
 *     that fit are kept or taken from the old fixed attributes, and the
 *     product is flagged specsReview when required ones are missing.
 *   - Otherwise nothing changes.
 * Returns the template to index with after saving, or null.
 */
const applySpecs = async (product, body, { isNew = false, categoryChanged = false } = {}) => {
  const template = await templates.resolve(product.category);
  if (body.specs !== undefined) {
    product.specs = specService.assertValid(template.fields, body.specs, { requireAll: true });
    product.specsReview = false;
  } else if (isNew || categoryChanged) {
    const kept = isNew ? {} : specService.keepCompatible(template.fields, product.specs);
    const merged = { ...specService.fromLegacy(template.fields, { brand: product.brand, attributes: product.attributes?.toObject?.() || product.attributes }), ...kept };
    const { specs, errors } = specService.validate(template.fields, merged, { requireAll: true });
    product.specs = specs;
    product.specsReview = errors.length > 0;
  } else {
    return null;
  }
  product.templateVersion = template.version;
  return template;
};

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// @desc    Get all active products for buyers (Public)
// @route   GET /api/products
// @access  Public / Buyer / Admin
// Query:   ?search=&status=&page=&limit= (the affiliate share screen relies on
//          all three; absent params keep the original "every active product"
//          behaviour so existing clients are unaffected).
exports.getAllProducts = async (req, res) => {
  try {
    const { search } = req.query;
    // This route is public: only live products are ever listed, whatever
    // status the caller asks for. Vendors see their drafts via /vendor/me.
    const query = { status: "ACTIVE" };
    if (req.query.vendorId && orm.isValidObjectId(String(req.query.vendorId))) {
      query.vendor = String(req.query.vendorId);
    }
    if (search && String(search).trim()) {
      const pattern = new RegExp(escapeRegex(String(search).trim()), "i");
      query.$or = [{ name: pattern }, { description: pattern }, { brand: pattern }];
    }

    const page = parseInt(req.query.page, 10);
    const limit = parseInt(req.query.limit, 10);

    // Cost prices are the seller's private margins; never on public routes.
    let cursor = Product.find(query)
      .select("-costPrice")
      .populate("vendor", "Fullname companyName role")
      .populate("category", "name slug")
      .sort({ createdAt: -1 });

    if (Number.isFinite(limit) && limit > 0) {
      cursor = cursor.limit(Math.min(limit, 200));
      if (Number.isFinite(page) && page > 1) cursor = cursor.skip((page - 1) * limit);
    }

    const products = (await cursor).map(plain);
    await ratings.attach(products);
    const total = await Product.countDocuments(query);

    return res.status(200).json({
      count: products.length,
      total,
      page: Number.isFinite(page) && page > 0 ? page : 1,
      limit: Number.isFinite(limit) && limit > 0 ? limit : products.length,
      products,
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

// @desc    Get logged-in vendor's OWN products only
// @route   GET /api/products/vendor/me
// @access  Private (Vendor Only)
exports.getVendorProducts = async (req, res) => {
  try {
    const vendorId = req.vendorId || req.targetVendorId || req.user.id;
    const query = { $or: [{ vendor: vendorId }, { vendor: req.user.id }] };
    if (req.query.store === "primary") query.store = null;
    else if (orm.isValidObjectId(req.query.store)) query.store = req.query.store;
    const products = (await Product.find(query)
      .populate("category", "name")
      .populate("store", "storeName slug isPrimary")).map(plain);
    await variants.attach(products);
    await ratings.attach(products);

    return res.status(200).json({ count: products.length, products });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

// @desc    Create a product (Vendor / Admin)
// @route   POST /api/products
// @access  Private (Vendor / Admin)
exports.createProduct = async (req, res) => {
  try {
    const vendorId = req.vendorId || req.targetVendorId || req.user.id;
    // Free plan listing limit (only while the subscription program is on).
    if (req.user.role !== "super_admin") {
      try {
        await require("../services/plans.service").assertCanList(vendorId, () => Product.countDocuments({ vendor: vendorId }));
      } catch (limitError) {
        return res.status(limitError.statusCode || 403).json({ message: limitError.message, code: limitError.code });
      }
    }
    const payload = normalizeProductPayload(req.body, req);
    const categoryError = await checkCategory(payload.category);
    if (categoryError) return res.status(400).json({ message: categoryError });
    const storeCheck = await checkProductStore(vendorId, payload.store);
    if (storeCheck.error) return res.status(400).json({ message: storeCheck.error });
    const dealError = checkDeal(payload);
    if (dealError) return res.status(400).json({ message: dealError });
    delete payload.dealSold;
    // Until Ikiguzi approves the seller, a product meant to go live waits.
    const approved = await listingApproval.sellerApproved(vendorId);
    const product = new Product({
      ...payload,
      status: listingApproval.statusFor(approved, payload.status || "ACTIVE"),
      store: storeCheck.store ?? null,
      vendor: vendorId,
    });
    const template = await applySpecs(product, req.body, { isNew: true });

    await product.save();
    if (template) await specService.reindex(product._id);
    const waiting = product.status === listingApproval.PENDING;
    return res.status(201).json({ message: waiting ? `Product saved. ${WAITING_NOTE}` : "Product created successfully", product: plain(product), waitingForApproval: waiting });
  } catch (error) {
    if (error.code === 11000) {
      const field = Object.keys(error.keyPattern || {})[0] || "field";
      return res.status(409).json({
        message: `A product with this ${field} already exists. Please choose a different ${field}.`,
      });
    }
    return res.status(error.statusCode || 400).json({ message: error.message, ...(error.errors ? { errors: error.errors } : {}) });
  }
};

// @desc    Update product (Vendor updates OWN product; Admin updates any)
// @route   PUT /api/products/:id
// @access  Private (Vendor / Admin)
// @desc    Update product (Vendor updates OWN product; Admin updates any)
// @route   PUT /api/products/:id
// @access  Private (Vendor / Admin)
exports.updateProduct = async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);

    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }

    // 1. Ownership check — vendor or authorized staff can edit product
    const vendorId = req.vendorId || req.targetVendorId || req.user.id;
    const isOwner =
      product.vendor.toString() === req.user.id.toString() ||
      product.vendor.toString() === vendorId.toString();

    if (req.user.role !== "super_admin" && !isOwner) {
      return res.status(403).json({
        message: "Access denied. You can only update your own products.",
      });
    }

    // 2. Admin cannot alter stock quantity on a vendor's product
    if (
      req.user.role === "super_admin" &&
      product.vendor.toString() !== req.user.id.toString() &&
      req.body.stockQuantity !== undefined &&
      req.body.stockQuantity !== product.stockQuantity
    ) {
      return res.status(403).json({
        message:
          "Access denied. Admin is not allowed to modify vendor stock quantity.",
      });
    }

    // 2. Prepare payload copy
    const updates = normalizeProductPayload(req.body, req);
    const categoryChanged = updates.category !== undefined && String(updates.category) !== String(product.category?._id || product.category);
    if (categoryChanged) {
      const categoryError = await checkCategory(updates.category);
      if (categoryError) return res.status(400).json({ message: categoryError });
    } else {
      delete updates.category;
    }

    if (updates.store !== undefined) {
      const storeCheck = await checkProductStore(product.vendor, updates.store);
      if (storeCheck.error) return res.status(400).json({ message: storeCheck.error });
      updates.store = storeCheck.store;
    }

    // Prevent changing immutable unique indexes
    delete updates.sku;
    delete updates.slug;
    const dealError = checkDeal(updates, product);
    if (dealError) return res.status(400).json({ message: dealError });
    if (updates.dealSold !== 0) delete updates.dealSold;
    // With variants, stock is the sum of the variants' stock: set it per variant.
    if (updates.stockQuantity !== undefined && (await ProductVariant.countDocuments({ product: product._id }))) delete updates.stockQuantity;

    if (updates.media) {
      updates.media = { ...(product.media?.toObject?.() || product.media || {}), ...updates.media };
    }
    if (updates.attributes) {
      updates.attributes = { ...(product.attributes?.toObject?.() || product.attributes || {}), ...updates.attributes };
    }

    // Add before product.save() inside updateProduct
    if (updates.stockQuantity !== undefined) {
      if (updates.stockQuantity <= 0) {
        updates.stockQuantity = 0;
        updates.status = "OUT_OF_STOCK";
      } else if (
        product.status === "OUT_OF_STOCK" &&
        updates.stockQuantity > 0
      ) {
        updates.status = "ACTIVE"; // Auto-reactivate when re-stocked
      }
    }
    // A product waiting for approval keeps waiting, whatever its stock.
    if (updates.status !== undefined || product.status === listingApproval.PENDING) {
      const wanted = updates.status ?? product.status;
      const approved = await listingApproval.sellerApproved(product.vendor);
      updates.status = wanted === listingApproval.PENDING
        ? (approved ? ((updates.stockQuantity ?? product.stockQuantity) > 0 ? "ACTIVE" : "OUT_OF_STOCK") : wanted)
        : listingApproval.statusFor(approved, wanted);
    }
    // 3. Apply updates and save
    Object.assign(product, updates);
    const template = await applySpecs(product, req.body, { categoryChanged });
    await product.save();
    if (template) await specService.reindex(product._id);

    return res
      .status(200)
      .json({ message: product.status === listingApproval.PENDING ? `Product saved. ${WAITING_NOTE}` : "Product updated successfully", product: plain(product), waitingForApproval: product.status === listingApproval.PENDING });
  } catch (error) {
    return res.status(error.statusCode || 400).json({ message: error.message, ...(error.errors ? { errors: error.errors } : {}) });
  }
};

// @desc    Delete product (Vendor deletes OWN product; Admin deletes any)
// @route   DELETE /api/products/:id
// @access  Private (Vendor / Admin)
exports.deleteProduct = async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);

    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }

    // Ownership check
    const vendorId = req.vendorId || req.targetVendorId || req.user.id;
    const isOwner =
      product.vendor.toString() === req.user.id.toString() ||
      product.vendor.toString() === vendorId.toString();

    if (req.user.role !== "super_admin" && !isOwner) {
      return res.status(403).json({
        message: "Access denied. You can only delete your own products.",
      });
    }

    await product.deleteOne();
    return res.status(200).json({ message: "Product deleted successfully" });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

// @desc    Get single product details by ID (Public)
// @route   GET /api/products/:id
// @access  Public
exports.getProductById = async (req, res) => {
  try {
    // Public route: only live products. Storefront links may use the public
    // id (MVEC-PRD-…); dashboards use the database id.
    const { id } = req.params;
    const product = await Product.findOne(orm.isValidObjectId(id) ? { _id: id } : { publicId: String(id) })
      .populate("vendor", "Fullname companyName role")
      .populate("category", "name slug");

    // Drafts and hidden products are visible only to their seller and admins.
    const vendorId = String(product?.vendor?._id || product?.vendor || "");
    const canSeeHidden = req.user && (req.user.role === "super_admin" || String(req.user.id) === vendorId || String(req.vendorId || "") === vendorId);
    if (!product || (!["ACTIVE", "OUT_OF_STOCK"].includes(product.status) && !canSeeHidden)) {
      return res.status(404).json({ message: "Product not found" });
    }

    // Only the seller and admins see the cost price.
    const body = plain(product);
    if (!canSeeHidden) delete body.costPrice;
    await variants.attach(body);
    await ratings.attach(body);
    body.sellerBadges = await badges.forSeller(vendorId);
    // Specifications in template order, and the category path for the breadcrumb.
    Object.assign(body, await browse.detailsFor(body));
    return res.status(200).json({ product: body });
  } catch (error) {
    console.error("Error fetching product by ID:", error);
    return res
      .status(500)
      .json({ message: "Invalid Product ID or server error" });
  }
};

// @desc    Get single product details by Slug (Public / SEO Friendly)
// @route   GET /api/products/slug/:slug
// @access  Public
exports.getProductBySlug = async (req, res) => {
  try {
    const product = await Product.findOne({ slug: String(req.params.slug), status: { $in: ["ACTIVE", "OUT_OF_STOCK"] } })
      .select("-costPrice")
      .populate("vendor", "Fullname companyName role")
      .populate("category", "name slug");

    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }

    const body = plain(product);
    await variants.attach(body);
    await ratings.attach(body);
    body.sellerBadges = await badges.forSeller(String(product.vendor?._id || product.vendor || ""));
    Object.assign(body, await browse.detailsFor(body));
    return res.status(200).json({ product: body });
  } catch (error) {
    console.error("Error fetching product by slug:", error);
    return res.status(500).json({ message: "Invalid Product ID or server error" });
  }
};

// @desc    Get recommended products (sorted by rating and recency)
// @route   GET /api/products/recommendations
// @access  Public
// Personal when signed in: active products from categories the buyer ordered
// or saved, excluding what they already bought; topped up with popular items.
exports.getRecommendations = async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 8, 1), 24);
    const PUBLIC_FIELDS = "-costPrice";
    const populate = (q) => q.populate("vendor", "companyName logoUrl role").populate("category", "name slug");

    let picks = [];
    let personalized = false;
    if (req.user?.id) {
      const Order = require("../models/Order");
      const User = require("../models/User");
      const [orders, me] = await Promise.all([
        Order.find({ user: req.user.id, paymentStatus: { $in: ["PAID", "REFUNDED"] } }).select("items").sort({ createdAt: -1 }).limit(20),
        User.findById(req.user.id).select("wishlist"),
      ]);
      const bought = new Set(orders.flatMap((o) => (o.items || []).map((i) => String(i.product))));
      const categoryIds = [...new Set(orders.flatMap((o) => (o.items || []).map((i) => i.category && String(i.category)).filter(Boolean)))];
      const savedIds = (me?.wishlist || []).map((w) => String(w.product));
      if (savedIds.length) {
        const saved = await Product.find({ _id: { $in: savedIds } }).select("category");
        saved.forEach((p) => p.category && categoryIds.push(String(p.category)));
      }
      if (categoryIds.length) {
        const found = await populate(Product.find({ status: "ACTIVE", category: { $in: [...new Set(categoryIds)] } }).select(PUBLIC_FIELDS).sort({ createdAt: -1 }).limit(limit * 2));
        picks = found.filter((p) => !bought.has(String(p._id)) && !savedIds.includes(String(p._id))).slice(0, limit);
        personalized = picks.length > 0;
      }
    }
    if (picks.length < limit) {
      const have = new Set(picks.map((p) => String(p._id)));
      const popular = await populate(Product.find({ status: "ACTIVE" }).select(PUBLIC_FIELDS).sort({ createdAt: -1 }).limit(limit + have.size));
      picks = picks.concat(popular.filter((p) => !have.has(String(p._id)))).slice(0, limit);
    }
    // `recommendations` kept for older clients.
    picks = picks.map(plain);
    await ratings.attach(picks);
    return res.status(200).json({ products: picks, recommendations: picks, personalized });
  } catch (error) {
    console.error("Recommendations failed:", error);
    return res.status(500).json({ message: "We could not load recommendations right now. Please try again." });
  }
};

exports.normalizeProductPayload = normalizeProductPayload;

// @desc    Bulk product upload: up to 200 products in one request (the seller's
//          spreadsheet, read in the browser). Every row goes through exactly
//          the same rules as adding one product by hand.
// @route   POST /api/products/bulk   { products: [ {...}, ... ] }
// @access  Private (Vendor / staff with product permission)
exports.bulkCreateProducts = async (req, res) => {
  const rows = Array.isArray(req.body?.products) ? req.body.products : [];
  if (!rows.length) return res.status(400).json({ message: "Add at least one product row." });
  if (rows.length > 200) return res.status(400).json({ message: "Upload up to 200 products at a time." });
  const results = [];
  for (const [i, row] of rows.entries()) {
    const outcome = await new Promise((resolve) => {
      const fakeRes = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(body) { resolve({ status: this.statusCode, body }); return this; },
      };
      exports.createProduct({ ...req, body: row }, fakeRes).catch((e) => resolve({ status: 500, body: { message: e.message } }));
    });
    const ok = outcome.status < 300;
    results.push({ row: i + 1, name: row?.name || "", ok, message: ok ? "Created" : outcome.body?.message || "Not created", id: ok ? outcome.body?.product?._id || outcome.body?.product?.id : undefined });
    // Stop early once the Free plan limit is reached: the rest would fail the same way.
    if (!ok && outcome.body?.code === "PREMIUM_REQUIRED") break;
  }
  const created = results.filter((r) => r.ok).length;
  return res.status(created ? 201 : 400).json({ message: `${created} of ${rows.length} product${rows.length === 1 ? "" : "s"} created.`, created, results });
};

// @desc    Replace a product's sizes/colours (each with its own stock and price)
// @route   PUT /api/products/:id/variants   { variants: [{ id?, options: { Size, Color }, price?, stockQuantity, sku?, image? }] }
// @access  Private (the product's seller, staff with canManageProducts, admin)
exports.setProductVariants = async (req, res) => {
  try {
    if (!orm.isValidObjectId(req.params.id)) return res.status(404).json({ message: "Product not found" });
    const product = await Product.findById(req.params.id).lean();
    if (!product) return res.status(404).json({ message: "Product not found" });
    const vendorId = String(req.vendorId || req.targetVendorId || req.user.id);
    if (req.user.role !== "super_admin" && String(product.vendor) !== vendorId && String(product.vendor) !== String(req.user.id)) {
      return res.status(403).json({ message: "Access denied. You can only change your own products." });
    }
    const result = await variants.setVariants(product._id, req.body?.variants || []);
    await specService.reindex(product._id); // variant values are filterable too
    return res.status(200).json({ message: result.variants.length ? `${result.variants.length} option${result.variants.length === 1 ? "" : "s"} saved.` : "Options removed.", ...result });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ message: error.message });
  }
};

// @desc    Flash deals: on now (ending soonest first) and starting within a day
// @route   GET /api/products/deals
// @access  Public
exports.getDeals = async (req, res) => {
  try {
    const now = new Date();
    const soon = new Date(now.getTime() + 24 * 3600 * 1000);
    const rows = await Product.find({ status: "ACTIVE", dealPrice: { $gt: 0 }, dealEndsAt: { $gt: now }, dealStartsAt: { $lte: soon } })
      .select("-costPrice")
      .populate("vendor", "Fullname companyName role")
      .populate("category", "name slug")
      .sort({ dealEndsAt: 1 })
      .limit(100);
    const products = rows.map(plain).filter((p) => p.deal);
    await ratings.attach(products);
    return res.status(200).json({
      live: products.filter((p) => p.deal.live),
      upcoming: products.filter((p) => !p.deal.live),
      serverTime: now,
    });
  } catch (error) {
    return res.status(500).json({ message: "We could not load today's deals. Please try again." });
  }
};


/** Live products by id, in that order, as the shop shows them (no cost prices). */
async function shapeProducts(ids) {
  if (!ids.length) return [];
  const docs = (await Product.find({ _id: { $in: ids }, status: { $in: ["ACTIVE", "OUT_OF_STOCK"] } })
    .select("-costPrice")
    .populate("vendor", "Fullname companyName role")
    .populate("category", "name slug")).map(plain);
  await variants.attach(docs);
  await ratings.attach(docs);
  const byId = new Map(docs.map((d) => [String(d._id || d.id), d]));
  return ids.map((id) => byId.get(String(id))).filter(Boolean);
}

// @desc    Shop browsing on the server: category subtree, search, specification
//          filters (f[slug]=a,b or f[slug]=min..max), price, deals, sort, paging
// @route   GET /api/products/browse
// @access  Public
exports.browseProducts = async (req, res) => {
  try {
    return res.status(200).json(await browse.browse(req.query, { shape: shapeProducts }));
  } catch (error) {
    return res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : "We couldn't load products right now. Please try again." });
  }
};

// @desc    Compare 2–4 products by their comparable specifications
// @route   GET /api/products/compare?ids=a,b,c
// @access  Public
exports.compareProducts = async (req, res) => {
  try {
    return res.status(200).json(await browse.compare(req.query.ids, { shape: shapeProducts }));
  } catch (error) {
    return res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : "We couldn't compare these products right now." });
  }
};
