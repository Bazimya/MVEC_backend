// Category specification templates. A category's form is resolved from the
// root down: each level's own fields (category_attributes) are added, a
// child's entry for the same attribute overrides it in place (required,
// label, options, units, flags), and `disabled: true` removes an inherited
// field for that category and everything below it.
//
// Every change bumps templateVersion on the category and all its descendants
// (their resolved forms changed too), records the resolved form in
// category_template_versions, and re-checks their products: one that no longer
// fits (a field became required, an option it used was removed) is flagged
// specsReview, never hidden, changed or rejected.
const Category = require("../models/Category");
const Attribute = require("../models/Attribute");
const CategoryAttribute = require("../models/CategoryAttribute");
const CategoryTemplateVersion = require("../models/CategoryTemplateVersion");
const Product = require("../models/Product");
const orm = require("../database/orm");
const specs = require("./productSpec.service");

const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const idOf = (v) => String(v?._id || v?.id || v || "");
const OVERRIDABLE = ["label", "options", "units", "filterable", "searchable", "comparable", "variation", "description"];
const MAX_DEPTH = 20;

// Resolved templates, cleared on any category, attribute or template change.
const CACHE_MS = 5 * 60 * 1000;
const cache = new Map();
const invalidate = () => cache.clear();

/** The category and its ancestors, root first. */
async function lineage(categoryId) {
  const chain = [];
  const seen = new Set();
  let id = idOf(categoryId);
  while (id && !seen.has(id) && chain.length < MAX_DEPTH) {
    seen.add(id);
    const cat = await Category.findById(id).select("name slug parentId active templateVersion").lean();
    if (!cat) break;
    chain.unshift(cat);
    id = cat.parentId ? idOf(cat.parentId) : null;
  }
  return chain;
}

/** Every category under `categoryId` (not including it). */
async function descendants(categoryId) {
  const all = await Category.find({}).select("parentId").lean();
  const children = new Map();
  for (const c of all) {
    const p = c.parentId ? idOf(c.parentId) : null;
    if (p) children.set(p, [...(children.get(p) || []), idOf(c)]);
  }
  const out = [];
  const stack = [...(children.get(idOf(categoryId)) || [])];
  while (stack.length) {
    const id = stack.pop();
    if (out.includes(id)) continue;
    out.push(id);
    stack.push(...(children.get(id) || []));
  }
  return out;
}

const fieldFrom = (attribute, row, level) => {
  const o = row.overrides || {};
  const pick = (k) => (o[k] !== undefined && o[k] !== null ? o[k] : attribute[k]);
  return {
    attributeId: idOf(attribute),
    slug: attribute.slug,
    name: o.label || attribute.name,
    description: pick("description") || "",
    inputType: attribute.inputType,
    options: pick("options") || [],
    units: pick("units") || [],
    defaultValue: attribute.defaultValue ?? null,
    required: Boolean(row.required),
    filterable: Boolean(pick("filterable")),
    searchable: Boolean(pick("searchable")),
    comparable: Boolean(pick("comparable")),
    variation: Boolean(pick("variation")),
    inheritedFrom: { id: idOf(level), name: level.name },
  };
};

/**
 * The form for a category: { category, version, path, fields }. Each field:
 * { attributeId, slug, name, inputType, options, units, required, filterable,
 *   searchable, comparable, variation, inheritedFrom: { id, name } }.
 */
async function resolve(categoryId) {
  const key = idOf(categoryId);
  const hit = cache.get(key);
  if (hit && hit.at > Date.now() - CACHE_MS) return hit.value;
  const chain = await lineage(key);
  if (!chain.length) throw httpError(404, "Category not found.");
  const rows = await CategoryAttribute.find({ category: { $in: chain.map(idOf) } }).sort({ position: 1 }).lean();
  const attrs = new Map((await Attribute.find({ _id: { $in: [...new Set(rows.map((r) => idOf(r.attribute)))] } }).lean()).map((a) => [idOf(a), a]));
  const fields = new Map();
  for (const level of chain) {
    for (const row of rows.filter((r) => idOf(r.category) === idOf(level))) {
      const attribute = attrs.get(idOf(row.attribute));
      if (!attribute) continue;
      if (row.disabled || !attribute.active) { fields.delete(attribute.slug); continue; }
      fields.set(attribute.slug, fieldFrom(attribute, row, level)); // a child's entry replaces the parent's, keeping its place
    }
  }
  const self = chain[chain.length - 1];
  const value = {
    category: { id: idOf(self), name: self.name, slug: self.slug, active: self.active },
    version: self.templateVersion || 1,
    path: chain.map((c) => ({ id: idOf(c), name: c.name, slug: c.slug })),
    fields: [...fields.values()],
  };
  cache.set(key, { at: Date.now(), value });
  return value;
}

/** A category's own rows, as the admin edits them (disabled ones included). */
async function ownFields(categoryId) {
  const rows = await CategoryAttribute.find({ category: idOf(categoryId) }).populate("attribute").sort({ position: 1 }).lean();
  return rows.map((r) => ({
    id: idOf(r), attributeId: idOf(r.attribute), slug: r.attribute?.slug, name: r.attribute?.name, inputType: r.attribute?.inputType,
    required: Boolean(r.required), disabled: Boolean(r.disabled), position: r.position, overrides: r.overrides || {},
  }));
}

function cleanOverrides(raw = {}, attribute) {
  const out = {};
  for (const k of OVERRIDABLE) {
    if (raw[k] === undefined || raw[k] === null || raw[k] === "") continue;
    if (k === "options" || k === "units") {
      if (!Array.isArray(raw[k])) throw httpError(400, `${attribute.name}: ${k} must be a list.`);
      const list = [...new Set(raw[k].map((x) => String(x).trim()).filter(Boolean))].slice(0, 200);
      if (list.length) out[k] = list;
    } else if (k === "label" || k === "description") out[k] = String(raw[k]).trim().slice(0, 120);
    else out[k] = Boolean(raw[k]);
  }
  return out;
}

/**
 * Replaces a category's own fields with `fields` (in order):
 * [{ attributeId | slug, required, disabled, overrides }]. Admins only.
 * Returns the new resolved template and how many products were flagged.
 */
async function setFields(categoryId, fields, { user = null, note = "" } = {}) {
  if (!Array.isArray(fields)) throw httpError(400, "Send the fields as a list.");
  if (fields.length > 100) throw httpError(400, "A category can have at most 100 fields of its own.");
  const category = await Category.findById(categoryId);
  if (!category) throw httpError(404, "Category not found.");
  const wanted = [];
  const seen = new Set();
  for (const f of fields) {
    const query = f.attributeId && orm.isValidObjectId(f.attributeId) ? { _id: f.attributeId } : { slug: String(f.slug || "").trim() };
    const attribute = await Attribute.findOne(query).lean();
    if (!attribute) throw httpError(400, `Unknown attribute ${f.slug || f.attributeId}. Create it in the attribute library first.`);
    if (seen.has(idOf(attribute))) throw httpError(400, `${attribute.name} is listed twice.`);
    seen.add(idOf(attribute));
    wanted.push({ attribute, required: Boolean(f.required) && !f.disabled, disabled: Boolean(f.disabled), overrides: cleanOverrides(f.overrides || {}, attribute) });
  }
  const existing = await CategoryAttribute.find({ category: idOf(category) });
  const byAttr = new Map(existing.map((r) => [idOf(r.attribute), r]));
  for (const [position, w] of wanted.entries()) {
    const row = byAttr.get(idOf(w.attribute));
    const values = { required: w.required, disabled: w.disabled, overrides: w.overrides, position };
    if (row) { Object.assign(row, values); await row.save(); byAttr.delete(idOf(w.attribute)); }
    else await CategoryAttribute.create({ category: idOf(category), attribute: idOf(w.attribute), ...values });
  }
  for (const row of byAttr.values()) await CategoryAttribute.deleteOne({ _id: row._id });
  const changed = await bumpVersions(idOf(category), { user, note: note || "Template changed" });
  return { template: await resolve(idOf(category)), ...changed };
}

/**
 * A template above or at `categoryId` changed: new version for it and every
 * descendant, a record of each resolved form, and their products re-checked.
 */
async function bumpVersions(categoryId, { user = null, note = "" } = {}) {
  invalidate();
  const ids = [idOf(categoryId), ...(await descendants(categoryId))];
  for (const id of ids) {
    await Category.updateOne({ _id: id }, { $inc: { templateVersion: 1 } });
    const t = await resolve(id);
    await CategoryTemplateVersion.create({
      category: id, version: t.version, changedBy: user ? idOf(user) : null, note: String(note).slice(0, 300),
      fields: t.fields.map((f) => ({ slug: f.slug, name: f.name, inputType: f.inputType, required: f.required, options: f.options, units: f.units, variation: f.variation })),
    });
  }
  const flagged = await revalidate(ids);
  return { categories: ids.length, flagged };
}

/**
 * Re-checks the products in `categoryIds` against their current template.
 * Products with no specs yet are filled from their old fixed attributes where
 * those fit. Returns how many now need review (specsReview).
 */
async function revalidate(categoryIds) {
  let flagged = 0;
  for (const id of categoryIds) {
    const t = await resolve(id);
    const products = await Product.find({ category: id }).select("specs specsReview brand attributes templateVersion").lean();
    for (const p of products) {
      // The seller's values are never rewritten: values that no longer fit stay
      // on the product (and out of the filters) until the seller fixes them.
      const had = p.specs && Object.keys(p.specs).length > 0;
      const current = had ? p.specs : specs.fromLegacy(t.fields, p);
      const { specs: valid, errors } = specs.validate(t.fields, current, { requireAll: true });
      const review = errors.length > 0;
      if (review) flagged += 1;
      await Product.updateOne({ _id: p._id }, { $set: { ...(had ? {} : { specs: valid }), specsReview: review, templateVersion: t.version } });
      await specs.writeIndex(p._id, t.fields, valid);
    }
  }
  return flagged;
}

async function versions(categoryId) {
  return CategoryTemplateVersion.find({ category: idOf(categoryId) }).sort({ version: -1 }).limit(50).lean();
}

module.exports = { resolve, ownFields, setFields, bumpVersions, revalidate, versions, lineage, descendants, invalidate };
