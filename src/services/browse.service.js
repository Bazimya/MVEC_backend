// Buyer browsing, done on the server: category (with everything below it),
// text search (names, brands, descriptions and searchable specifications),
// specification filters from the category template, price, deals, sorting and
// paging. Only the requested page of products is loaded in full and sent.
//
//   spec filters: { ram: ["8 GB", "16 GB"], "screen-size": { min: 13, max: 15.6 } }
//   (values of one field: any of them; different fields: all of them)
const Product = require("../models/Product");
const ProductSpec = require("../models/ProductSpec");
const Category = require("../models/Category");
const orm = require("../database/orm");
const templates = require("./template.service");
const specService = require("./productSpec.service");
const { effectivePrice, dealView } = require("../utils/pricing.util");

const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const idOf = (v) => String(v?._id || v?.id || v || "");
const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const LIVE = "ACTIVE";
const MAX_LIMIT = 60;

/** An id, slug or exact name → the live category, or null. */
async function findCategory(value) {
  if (!value) return null;
  const v = String(value).trim();
  const query = orm.isValidObjectId(v) ? { _id: v } : { $or: [{ slug: v }, { name: v }] };
  const cat = await Category.findOne(query).select("name slug active mergedIntoId parentId").lean();
  if (!cat) return null;
  if (!cat.active && cat.mergedIntoId) return Category.findById(cat.mergedIntoId).select("name slug active parentId").lean();
  return cat;
}

/** "8 GB,16 GB" or ["8 GB"] → list; "13..15.6" or { min, max } → range. */
function readFilter(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw) && ("min" in raw || "max" in raw)) return { min: raw.min, max: raw.max };
  const text = Array.isArray(raw) ? raw.join(",") : String(raw ?? "");
  const range = text.match(/^\s*(-?\d*\.?\d*)\s*\.\.\s*(-?\d*\.?\d*)\s*$/);
  if (range) return { min: range[1], max: range[2] };
  const values = text.split(",").map((x) => x.trim()).filter(Boolean).slice(0, 30);
  return values.length ? { values } : null;
}

/** Product ids matching one spec filter. */
async function idsForFilter(slug, filter) {
  const query = { attributeSlug: slug };
  if (filter.values) query.valueText = { $in: filter.values };
  else {
    query.valueNumber = {};
    if (filter.min !== "" && filter.min !== undefined && Number.isFinite(Number(filter.min))) query.valueNumber.$gte = Number(filter.min);
    if (filter.max !== "" && filter.max !== undefined && Number.isFinite(Number(filter.max))) query.valueNumber.$lte = Number(filter.max);
    if (!Object.keys(query.valueNumber).length) return null;
  }
  return new Set((await ProductSpec.find(query).select("product").lean()).map((r) => idOf(r.product)));
}

const intersect = (a, b) => (a === null ? b : new Set([...a].filter((x) => b.has(x))));

/** Filters → the matching products' light rows (no images or descriptions). */
async function candidates({ category, q, deal, stock, vendor, specs = {} }) {
  const filter = { status: LIVE };
  let categoryIds = null;
  if (category) {
    categoryIds = [idOf(category), ...(await templates.descendants(idOf(category)))];
    filter.category = { $in: categoryIds };
  }
  if (vendor && orm.isValidObjectId(String(vendor))) filter.vendor = String(vendor);
  if (stock) filter.stockQuantity = { $gt: 0 };

  let ids = null;
  for (const [slug, raw] of Object.entries(specs || {})) {
    const f = readFilter(raw);
    if (!f) continue;
    const hit = await idsForFilter(String(slug).slice(0, 80), f);
    if (hit) ids = intersect(ids, hit);
  }
  const needle = String(q || "").trim().slice(0, 100);
  if (needle) {
    const pattern = new RegExp(escapeRegex(needle), "i");
    const bySpec = (await ProductSpec.find({ valueText: pattern }).select("product").lean()).map((r) => idOf(r.product));
    filter.$or = [{ name: pattern }, { brand: pattern }, { description: pattern }, { sku: pattern }, ...(bySpec.length ? [{ _id: { $in: bySpec } }] : [])];
  }
  if (ids) {
    if (!ids.size) return [];
    filter._id = { $in: [...ids] };
  }
  const rows = await Product.find(filter)
    .select("_id price discountPrice dealPrice dealStartsAt dealEndsAt dealQuantity dealSold stockQuantity createdAt name")
    .lean();
  const now = new Date();
  return rows
    .map((p) => ({ ...p, id: idOf(p), effective: effectivePrice(p, now), onSale: Boolean(dealView(p)?.live) || (Number(p.discountPrice) > 0 && Number(p.discountPrice) < Number(p.price)) }))
    .filter((p) => !deal || p.onSale);
}

/**
 * One page of products with what the shop page needs around it.
 * Returns { products, total, page, pages, limit, priceRange, category }.
 */
async function browse(query = {}, { shape }) {
  const category = query.category ? await findCategory(query.category) : null;
  if (query.category && !category) return { products: [], total: 0, page: 1, pages: 1, limit: 0, priceRange: null, category: null, notFound: true };
  // f[slug]=… (Express 5 keeps bracket keys flat) or an f / specs object.
  const specs = { ...(typeof query.f === "object" ? query.f : {}), ...(typeof query.specs === "object" ? query.specs : {}) };
  for (const [key, value] of Object.entries(query)) {
    const m = key.match(/^f\[(.+)\]$/);
    if (m) specs[m[1]] = value;
  }
  let rows = await candidates({ category, q: query.q, deal: query.deal === "true" || query.deal === true, stock: query.stock === "1", vendor: query.vendor, specs });
  const prices = rows.map((r) => r.effective);
  const priceRange = prices.length ? { min: Math.min(...prices), max: Math.max(...prices) } : null;
  const min = Number(query.min) || 0;
  const max = Number(query.max) || 0;
  if (min) rows = rows.filter((r) => r.effective >= min);
  if (max) rows = rows.filter((r) => r.effective <= max);

  const sort = String(query.sort || "newest");
  if (sort === "rating") {
    // Ratings are worked out from reviews; only the candidates' ids are needed.
    const rated = rows.map((r) => ({ _id: r.id }));
    await require("./rating.service").attach(rated);
    const score = new Map(rated.map((r) => [idOf(r), [Number(r.averageRating) || 0, Number(r.reviewCount) || 0]]));
    rows.sort((a, b) => score.get(b.id)[0] - score.get(a.id)[0] || score.get(b.id)[1] - score.get(a.id)[1]);
  } else if (sort === "price-low") rows.sort((a, b) => a.effective - b.effective);
  else if (sort === "price-high") rows.sort((a, b) => b.effective - a.effective);
  else rows.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || 12, 1), MAX_LIMIT);
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(Math.max(Number.parseInt(query.page, 10) || 1, 1), pages);
  const pageIds = rows.slice((page - 1) * limit, page * limit).map((r) => r.id);
  const products = await shape(pageIds);
  return { products, total, page, pages, limit, priceRange, category: category ? await categoryView(category) : null };
}

/** The category's path (breadcrumb) and live children with product counts. */
async function categoryView(category) {
  const id = idOf(category);
  const path = (await templates.lineage(id)).map((c) => ({ id: idOf(c), name: c.name, slug: c.slug }));
  const children = await Category.find({ parentId: id, active: true }).sort({ sortOrder: 1, name: 1 }).select("name slug imageUrl").lean();
  const counts = [];
  for (const c of children) {
    const ids = [idOf(c), ...(await templates.descendants(idOf(c)))];
    counts.push({ id: idOf(c), name: c.name, slug: c.slug, imageUrl: c.imageUrl || "", count: await Product.countDocuments({ category: { $in: ids }, status: LIVE }) });
  }
  const full = await Category.findById(id).select("description imageUrl metaTitle metaDescription").lean();
  return { id, name: category.name, slug: category.slug, description: full?.description || "", imageUrl: full?.imageUrl || "", metaTitle: full?.metaTitle || "", metaDescription: full?.metaDescription || "", path, children: counts };
}

/**
 * The buyer filters for a category, from its template: each filterable field
 * with its values and how many live products have each (dropdowns, colours,
 * text), or the lowest and highest value (numbers and measurements).
 */
async function filters(categoryValue) {
  const category = await findCategory(categoryValue);
  if (!category) throw httpError(404, "Category not found.");
  const template = await templates.resolve(idOf(category));
  const ids = [idOf(category), ...(await templates.descendants(idOf(category)))];
  const live = (await Product.find({ category: { $in: ids }, status: LIVE }).select("_id").lean()).map(idOf);
  const fields = template.fields.filter((f) => f.filterable);
  const rows = live.length && fields.length ? await ProductSpec.find({ product: { $in: live }, attributeSlug: { $in: fields.map((f) => f.slug) } }).select("product attributeSlug valueText valueNumber unit").lean() : [];
  const out = [];
  for (const f of fields) {
    const mine = rows.filter((r) => r.attributeSlug === f.slug);
    if (!mine.length) continue;
    if (["NUMBER", "MEASUREMENT", "RANGE"].includes(f.inputType)) {
      const nums = mine.map((r) => r.valueNumber).filter((n) => Number.isFinite(n));
      if (!nums.length) continue;
      out.push({ slug: f.slug, name: f.name, kind: "range", unit: f.units?.[0] || "", min: Math.min(...nums), max: Math.max(...nums) });
    } else {
      const counts = new Map();
      for (const r of mine) {
        const key = r.valueText;
        if (!counts.has(key)) counts.set(key, new Set());
        counts.get(key).add(idOf(r.product));
      }
      // Template order for dropdowns, most products first for free text.
      const order = f.options?.length ? (v) => { const i = f.options.indexOf(v); return i === -1 ? 999 : i; } : null;
      const values = [...counts.entries()].map(([value, set]) => ({ value, count: set.size }))
        .sort((a, b) => (order ? order(a.value) - order(b.value) : b.count - a.count || a.value.localeCompare(b.value)))
        .slice(0, 40);
      out.push({ slug: f.slug, name: f.name, kind: "values", values });
    }
  }
  return { category: { id: idOf(category), name: category.name, slug: category.slug }, filters: out };
}

/**
 * Side by side: 2–4 live products and the comparable specifications they have
 * (template order; a field none of them has is left out).
 */
async function compare(idsRaw, { shape }) {
  const ids = [...new Set(String(idsRaw || "").split(",").map((x) => x.trim()).filter((x) => orm.isValidObjectId(x)))].slice(0, 4);
  if (ids.length < 2) throw httpError(400, "Choose at least two products to compare.");
  const products = await shape(ids);
  const fields = [];
  const seen = new Set();
  const rows = [];
  for (const p of products) {
    const t = p.category ? await templates.resolve(idOf(p.category)).catch(() => null) : null;
    const list = (t?.fields || []).filter((f) => f.comparable);
    for (const f of list) if (!seen.has(f.slug)) { seen.add(f.slug); fields.push({ slug: f.slug, name: f.name }); }
    rows.push({ product: p, values: Object.fromEntries(specService.present(list, p.specs || {}).map((s) => [s.slug, s.display])) });
  }
  const used = fields.filter((f) => rows.some((r) => r.values[f.slug]));
  return { fields: used, products: rows.map((r) => ({ ...r.product, compare: r.values })) };
}

/** Specifications and breadcrumb for one product page. */
async function detailsFor(product) {
  if (!product?.category) return { specifications: [], categoryPath: [] };
  const t = await templates.resolve(idOf(product.category)).catch(() => null);
  if (!t) return { specifications: [], categoryPath: [] };
  return { specifications: specService.present(t.fields, product.specs || {}), categoryPath: t.path };
}

module.exports = { browse, filters, compare, detailsFor, findCategory, readFilter };
