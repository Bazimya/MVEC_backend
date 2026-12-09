// The marketplace category tree, as Ikiguzi manages it. Sellers never create
// public categories; they ask for one (categoryRequest.service).
//
// Rules: slugs are unique (a subcategory's slug starts with its parent's); a
// category can't be its own parent or sit under one of its own descendants;
// switching one off or merging it never deletes products or touches order
// history; a category holding products or subcategories can't be removed,
// only switched off or merged.
const Category = require("../models/Category");
const Product = require("../models/Product");
const CategoryRequest = require("../models/CategoryRequest");
const CommissionRule = require("../models/CommissionRule");
const Promotion = require("../models/Promotion");
const orm = require("../database/orm");
const templates = require("./template.service");
const { slugify } = require("./catalogSeed.service");

const httpError = (statusCode, message, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });
const idOf = (v) => String(v?._id || v?.id || v || "");
const text = (v, max) => String(v ?? "").replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

async function load(id) {
  if (!orm.isValidObjectId(id)) throw httpError(404, "Category not found.");
  const category = await Category.findById(id);
  if (!category) throw httpError(404, "Category not found.");
  return category;
}

async function slugFor(name, parentId) {
  const parent = parentId ? await Category.findById(parentId).select("slug").lean() : null;
  const base = slugify(name);
  if (!base) throw httpError(400, "Give the category a name with letters or numbers.");
  return parent ? `${parent.slug}-${base}` : base;
}

/** Throws unless `parentId` may become the parent of `categoryId`. */
async function assertParent(categoryId, parentId) {
  if (!parentId) return null;
  if (!orm.isValidObjectId(parentId)) throw httpError(400, "Choose a valid parent category.");
  const parent = await Category.findById(parentId).select("name active").lean();
  if (!parent) throw httpError(404, "Parent category not found.");
  if (categoryId) {
    if (idOf(parentId) === idOf(categoryId)) throw httpError(422, "A category can't be its own parent.");
    if ((await templates.descendants(categoryId)).includes(idOf(parentId))) {
      throw httpError(422, `${parent.name} is inside this category, so it can't become its parent.`);
    }
  }
  return parent;
}

async function assertFreeSlug(slug, exceptId = null) {
  const clash = await Category.findOne({ slug, ...(exceptId ? { _id: { $ne: exceptId } } : {}) }).select("name active").lean();
  if (clash) throw httpError(409, `"${clash.name}" already uses this name here${clash.active ? "" : " (it is switched off)"}. Choose another name, or merge them.`, { categoryId: idOf(clash) });
}

const fields = (body) => ({
  ...(body.description !== undefined ? { description: text(body.description, 2000) } : {}),
  ...(body.imageUrl !== undefined ? { imageUrl: text(body.imageUrl, 500) || null } : {}),
  ...(body.sortOrder !== undefined ? { sortOrder: Number.parseInt(body.sortOrder, 10) || 0 } : {}),
  ...(body.metaTitle !== undefined ? { metaTitle: text(body.metaTitle, 160) || null } : {}),
  ...(body.metaDescription !== undefined ? { metaDescription: text(body.metaDescription, 320) || null } : {}),
});

async function create(body = {}) {
  const name = text(body.name, 120);
  if (name.length < 2) throw httpError(400, "Give the category a name.");
  await assertParent(null, body.parentId);
  const slug = await slugFor(name, body.parentId);
  await assertFreeSlug(slug);
  return Category.create({ name, slug, parentId: body.parentId || null, active: body.active !== false, ...fields(body) });
}

/**
 * Renames, moves, describes or switches a category on/off. Moving or renaming
 * changes its slug; its products stay where they are. A move changes the
 * inherited form, so templates below it get a new version.
 */
async function update(id, body = {}) {
  const category = await load(id);
  const moving = body.parentId !== undefined && idOf(body.parentId || "") !== idOf(category.parentId || "");
  if (moving) await assertParent(id, body.parentId || null);
  const name = body.name !== undefined ? text(body.name, 120) : category.name;
  if (name.length < 2) throw httpError(400, "Give the category a name.");
  const parentId = moving ? body.parentId || null : category.parentId;
  if (moving || name !== category.name) {
    const slug = await slugFor(name, parentId);
    await assertFreeSlug(slug, id);
    category.slug = slug;
  }
  category.name = name;
  category.parentId = parentId;
  Object.assign(category, fields(body));
  if (body.active !== undefined) category.active = Boolean(body.active);
  await category.save();
  templates.invalidate();
  if (moving) await templates.bumpVersions(id, { note: "Moved in the category tree" });
  return category;
}

/** [{ id, sortOrder, parentId? }] in one go (drag and drop). */
async function reorder(items = []) {
  if (!Array.isArray(items) || !items.length) throw httpError(400, "Send the categories in their new order.");
  for (const [i, item] of items.entries()) {
    const body = { sortOrder: item.sortOrder ?? i };
    if (item.parentId !== undefined) body.parentId = item.parentId;
    await update(item.id, body);
  }
  return { updated: items.length };
}

/**
 * Moves everything from `sourceId` into `targetId`: products (flagged for a
 * specification check), subcategories, open requests, commission rules and
 * promotions. The source is kept, switched off, pointing at the target.
 */
async function merge(sourceId, targetId) {
  const source = await load(sourceId);
  const target = await load(targetId);
  if (idOf(source) === idOf(target)) throw httpError(400, "Choose a different category to merge into.");
  if ((await templates.descendants(sourceId)).includes(idOf(target))) throw httpError(422, `${target.name} is inside ${source.name}. Move it out first, or merge the other way.`);
  const moved = await Product.updateMany({ category: idOf(source) }, { $set: { category: idOf(target), specsReview: true } });
  const children = await Category.updateMany({ parentId: idOf(source) }, { $set: { parentId: idOf(target) } });
  await CategoryRequest.updateMany({ parent: idOf(source) }, { $set: { parent: idOf(target) } });
  await CommissionRule.updateMany({ targetCategory: idOf(source) }, { $set: { targetCategory: idOf(target) } });
  await Promotion.updateMany({ category: idOf(source) }, { $set: { category: idOf(target) } });
  source.active = false;
  source.mergedIntoId = idOf(target);
  await source.save();
  await templates.bumpVersions(idOf(target), { note: `Merged ${source.name} into it` });
  return { source, target, productsMoved: moved.modifiedCount || 0, subcategoriesMoved: children.modifiedCount || 0 };
}

/** Products and sellers using a category and everything under it. */
async function usage(id) {
  const category = await load(id);
  const ids = [idOf(category), ...(await templates.descendants(id))];
  const products = await Product.find({ category: { $in: ids } }).select("vendor status").lean();
  return {
    category: { id: idOf(category), name: category.name },
    products: products.length,
    activeProducts: products.filter((p) => p.status === "ACTIVE").length,
    sellers: new Set(products.map((p) => idOf(p.vendor))).size,
    subcategories: ids.length - 1,
  };
}

/** The whole tree for the admin: every category (off ones too) with counts. */
async function adminTree() {
  const cats = await Category.find({}).sort({ sortOrder: 1, name: 1 }).lean();
  const products = await Product.find({}).select("category vendor status").lean();
  const fieldRows = await require("../models/CategoryAttribute").find({}).select("category").lean();
  const count = (key) => (list) => list.reduce((m, x) => m.set(idOf(x[key]), (m.get(idOf(x[key])) || 0) + 1), new Map());
  const byCat = count("category")(products);
  const ownFields = count("category")(fieldRows);
  const sellers = new Map();
  for (const p of products) sellers.set(idOf(p.category), new Set([...(sellers.get(idOf(p.category)) || []), idOf(p.vendor)]));
  const nodes = new Map(cats.map((c) => [idOf(c), {
    ...c, id: idOf(c), parentId: c.parentId ? idOf(c.parentId) : null, mergedIntoId: c.mergedIntoId ? idOf(c.mergedIntoId) : null,
    productCount: byCat.get(idOf(c)) || 0, sellerCount: sellers.get(idOf(c))?.size || 0, ownFieldCount: ownFields.get(idOf(c)) || 0, children: [],
  }]));
  const roots = [];
  for (const n of nodes.values()) (n.parentId && nodes.get(n.parentId) ? nodes.get(n.parentId).children : roots).push(n);
  // Totals include subcategories: products, and distinct sellers.
  const total = (n) => {
    const set = new Set(sellers.get(n.id) || []);
    n.totalProducts = n.productCount;
    for (const c of n.children) { const sub = total(c); n.totalProducts += c.totalProducts; sub.forEach((v) => set.add(v)); }
    n.sellerCount = set.size;
    return set;
  };
  roots.forEach(total);
  return roots;
}

/** Active categories only, nested, for pickers and buyer navigation. */
async function publicTree() {
  const cats = await Category.find({ active: true }).sort({ sortOrder: 1, name: 1 }).select("name slug parentId description imageUrl sortOrder").lean();
  const nodes = new Map(cats.map((c) => [idOf(c), { id: idOf(c), name: c.name, slug: c.slug, description: c.description || "", imageUrl: c.imageUrl || "", parentId: c.parentId ? idOf(c.parentId) : null, children: [] }]));
  const roots = [];
  for (const n of nodes.values()) (n.parentId && nodes.get(n.parentId) ? nodes.get(n.parentId).children : roots).push(n);
  return roots;
}

/** Category search for pickers: matches with their full path ("Electronics › Laptops"). */
async function search(q, { limit = 20 } = {}) {
  const needle = text(q, 80).toLowerCase();
  if (needle.length < 2) return [];
  const cats = await Category.find({ active: true }).select("name slug parentId").lean();
  const byId = new Map(cats.map((c) => [idOf(c), c]));
  const pathOf = (c) => { const out = []; let cur = c; const seen = new Set(); while (cur && !seen.has(idOf(cur))) { seen.add(idOf(cur)); out.unshift(cur.name); cur = cur.parentId ? byId.get(idOf(cur.parentId)) : null; } return out; };
  return cats
    .filter((c) => c.name.toLowerCase().includes(needle))
    .map((c) => ({ id: idOf(c), name: c.name, slug: c.slug, path: pathOf(c) }))
    .sort((a, b) => a.path.length - b.path.length || a.name.localeCompare(b.name))
    .slice(0, limit);
}

/**
 * Data health for the admin: products with no (live) category, products whose
 * specifications need a look, legacy and merged categories, and names that
 * look like duplicates.
 */
async function health() {
  const cats = await Category.find({}).select("name slug parentId active isSystem mergedIntoId").lean();
  const byId = new Map(cats.map((c) => [idOf(c), c]));
  const products = await Product.find({}).select("name category vendor status specsReview").lean();
  const brief = (p) => ({ id: idOf(p), name: p.name, status: p.status, category: byId.get(idOf(p.category))?.name || null });
  const noCategory = products.filter((p) => !p.category || !byId.has(idOf(p.category)));
  const inactiveCategory = products.filter((p) => p.category && byId.has(idOf(p.category)) && !byId.get(idOf(p.category)).active);
  const review = products.filter((p) => p.specsReview);
  const key = (name) => String(name).toLowerCase().replace(/&|\band\b|'s\b|[^a-z0-9]/g, "");
  const groups = new Map();
  for (const c of cats.filter((x) => x.active)) groups.set(key(c.name), [...(groups.get(key(c.name)) || []), c]);
  const view = (c) => ({ id: idOf(c), name: c.name, slug: c.slug, active: c.active, mergedInto: c.mergedIntoId ? byId.get(idOf(c.mergedIntoId))?.name || null : null });
  return {
    counts: {
      products: products.length, noCategory: noCategory.length, inactiveCategory: inactiveCategory.length, needsReview: review.length,
      categories: cats.length, legacy: cats.filter((c) => !c.isSystem).length, pendingRequests: await CategoryRequest.countDocuments({ status: { $in: ["PENDING", "UNDER_REVIEW"] } }),
    },
    noCategory: noCategory.slice(0, 100).map(brief),
    inactiveCategory: inactiveCategory.slice(0, 100).map(brief),
    needsReview: review.slice(0, 100).map(brief),
    legacyCategories: cats.filter((c) => !c.isSystem).map(view),
    duplicateCandidates: [...groups.values()].filter((g) => g.length > 1).map((g) => g.map(view)),
  };
}

/** Re-checks every product against its template (admin "Re-check all"). */
async function revalidateAll() {
  const ids = (await Product.distinct("category")).map(idOf).filter(Boolean);
  const flagged = await templates.revalidate(ids);
  return { categories: ids.length, flagged };
}

module.exports = { create, update, reorder, merge, usage, adminTree, publicTree, search, health, revalidateAll, load, assertParent, slugFor };
