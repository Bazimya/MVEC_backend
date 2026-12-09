// A seller's own product groupings for their store (Summer Collection, Best
// Sellers, Clearance…). They live beside the marketplace taxonomy and never
// change it: a product keeps its one marketplace category.
const SellerCollection = require("../models/SellerCollection");
const Product = require("../models/Product");
const { slugify } = require("./catalogSeed.service");

const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const idOf = (v) => String(v?._id || v?.id || v || "");
const text = (v, max) => String(v ?? "").replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const MAX_COLLECTIONS = 50;
const MAX_PRODUCTS = 500;

const view = (c) => { const p = c.toObject ? c.toObject() : c; return { ...p, id: idOf(p), products: p.products || [] }; };

async function ownProducts(vendorId, ids) {
  if (ids === undefined) return undefined;
  if (!Array.isArray(ids)) throw httpError(400, "Send the products as a list of ids.");
  const unique = [...new Set(ids.map(String))].slice(0, MAX_PRODUCTS);
  const mine = await Product.find({ _id: { $in: unique }, vendor: vendorId }).select("_id").lean();
  const owned = new Set(mine.map(idOf));
  const foreign = unique.filter((id) => !owned.has(id));
  if (foreign.length) throw httpError(400, "You can only add your own products to a collection.");
  return unique;
}

async function mine(vendorId) {
  return (await SellerCollection.find({ vendor: idOf(vendorId) }).sort({ position: 1, name: 1 }).lean()).map(view);
}

async function create(vendorId, body = {}) {
  const name = text(body.name, 80);
  if (name.length < 2) throw httpError(400, "Give the collection a name.");
  if ((await SellerCollection.countDocuments({ vendor: idOf(vendorId) })) >= MAX_COLLECTIONS) throw httpError(400, `You can have up to ${MAX_COLLECTIONS} collections.`);
  const slug = slugify(name).slice(0, 100);
  if (!slug) throw httpError(400, "Give the collection a name with letters or numbers.");
  if (await SellerCollection.exists({ vendor: idOf(vendorId), slug })) throw httpError(409, `You already have a collection called "${name}".`);
  return view(await SellerCollection.create({
    vendor: idOf(vendorId), name, slug, description: text(body.description, 500),
    products: (await ownProducts(idOf(vendorId), body.products)) || [], visible: body.visible !== false,
    position: Number.parseInt(body.position, 10) || 0,
  }));
}

async function update(vendorId, id, body = {}) {
  const c = await SellerCollection.findOne({ _id: id, vendor: idOf(vendorId) });
  if (!c) throw httpError(404, "Collection not found.");
  if (body.name !== undefined) {
    const name = text(body.name, 80);
    if (name.length < 2) throw httpError(400, "Give the collection a name.");
    const slug = slugify(name).slice(0, 100);
    if (await SellerCollection.exists({ vendor: idOf(vendorId), slug, _id: { $ne: c._id } })) throw httpError(409, `You already have a collection called "${name}".`);
    Object.assign(c, { name, slug });
  }
  if (body.description !== undefined) c.description = text(body.description, 500);
  if (body.visible !== undefined) c.visible = Boolean(body.visible);
  if (body.position !== undefined) c.position = Number.parseInt(body.position, 10) || 0;
  const products = await ownProducts(idOf(vendorId), body.products);
  if (products) c.products = products;
  await c.save();
  return view(c);
}

async function remove(vendorId, id) {
  const res = await SellerCollection.deleteOne({ _id: id, vendor: idOf(vendorId) });
  if (!res.deletedCount) throw httpError(404, "Collection not found.");
  return { deleted: true };
}

/** A store's visible collections with their live products, for buyers. */
async function forStore(vendorId) {
  const rows = await SellerCollection.find({ vendor: idOf(vendorId), visible: true }).sort({ position: 1, name: 1 }).lean();
  const ids = [...new Set(rows.flatMap((r) => r.products || []))];
  const live = new Set((await Product.find({ _id: { $in: ids }, status: { $in: ["ACTIVE", "OUT_OF_STOCK"] } }).select("_id").lean()).map(idOf));
  return rows.map((r) => ({ id: idOf(r), name: r.name, slug: r.slug, description: r.description || "", products: (r.products || []).filter((p) => live.has(String(p))) }));
}

module.exports = { mine, create, update, remove, forStore };
