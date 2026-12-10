// The reusable attribute library (RAM, Brand, Screen Size…). Admins create and
// edit attributes; categories use them in their templates (template.service).
// An attribute in use can't change its input type (stored values would stop
// fitting) and can't be deleted, only switched off.
const Attribute = require("../models/Attribute");
const CategoryAttribute = require("../models/CategoryAttribute");
const Category = require("../models/Category");
const templates = require("./template.service");
const { INPUT_TYPES } = require("../database/spec/catalog");
const { slugify } = require("./catalogSeed.service");

const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const idOf = (v) => String(v?._id || v?.id || v || "");
const text = (v, max) => String(v ?? "").replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const NEEDS_OPTIONS = ["SELECT", "MULTI_SELECT"];
const HAS_UNITS = ["MEASUREMENT", "DIMENSIONS"];

const list = (v) => [...new Set((Array.isArray(v) ? v : String(v || "").split(",")).map((x) => text(x, 80)).filter(Boolean))];

function shape(body, current = null) {
  const inputType = body.inputType !== undefined ? String(body.inputType).toUpperCase() : current?.inputType;
  if (!INPUT_TYPES.includes(inputType)) throw httpError(400, `Choose an input type: ${INPUT_TYPES.join(", ")}.`);
  const out = { inputType };
  if (body.name !== undefined) {
    out.name = text(body.name, 120);
    if (out.name.length < 2) throw httpError(400, "Give the attribute a name.");
  }
  if (body.description !== undefined) out.description = text(body.description, 1000);
  for (const flag of ["filterable", "searchable", "comparable", "variation", "active"]) if (body[flag] !== undefined) out[flag] = Boolean(body[flag]);
  if (body.options !== undefined) out.options = list(body.options).slice(0, 300);
  if (body.units !== undefined) out.units = list(body.units).slice(0, 10);
  if (body.defaultValue !== undefined) out.defaultValue = body.defaultValue === "" ? null : body.defaultValue;
  const options = out.options ?? current?.options ?? [];
  if (NEEDS_OPTIONS.includes(inputType) && !options.length) throw httpError(400, "A dropdown needs at least one option.");
  const units = out.units ?? current?.units ?? [];
  if (HAS_UNITS.includes(inputType) && !units.length) throw httpError(400, "A measurement needs at least one unit, for example kg.");
  if ((out.variation ?? current?.variation) && !["SELECT", "MULTI_SELECT", "COLOR", "MEASUREMENT", "TEXT"].includes(inputType)) {
    throw httpError(400, "Only dropdowns, colours, measurements and short text can be used for variations.");
  }
  return out;
}

async function all({ q = "", active } = {}) {
  const filter = {};
  if (active !== undefined) filter.active = active === true || active === "true";
  const rows = await Attribute.find(filter).sort({ name: 1 }).lean();
  const usage = await CategoryAttribute.find({}).select("attribute").lean();
  const uses = usage.reduce((m, r) => m.set(idOf(r.attribute), (m.get(idOf(r.attribute)) || 0) + 1), new Map());
  const needle = text(q, 80).toLowerCase();
  return rows
    .filter((a) => !needle || a.name.toLowerCase().includes(needle) || a.slug.includes(needle))
    .map((a) => ({ ...a, id: idOf(a), categoryCount: uses.get(idOf(a)) || 0 }));
}

async function create(body = {}) {
  const fields = shape(body);
  if (!fields.name) throw httpError(400, "Give the attribute a name.");
  const slug = slugify(body.slug || fields.name).slice(0, 80);
  if (!slug) throw httpError(400, "Give the attribute a name with letters or numbers.");
  if (await Attribute.exists({ slug })) throw httpError(409, `An attribute called "${slug}" already exists. Use it, or choose another name.`);
  return Attribute.create({ ...fields, slug, active: fields.active ?? true });
}

async function update(id, body = {}) {
  const attribute = await Attribute.findById(id);
  if (!attribute) throw httpError(404, "Attribute not found.");
  const fields = shape(body, attribute);
  const used = await CategoryAttribute.find({ attribute: idOf(attribute) }).select("category").lean();
  if (fields.inputType !== attribute.inputType && used.length) {
    throw httpError(409, `${attribute.name} is used by ${used.length} categor${used.length === 1 ? "y" : "ies"}. Its input type can't change; create a new attribute instead.`);
  }
  Object.assign(attribute, fields);
  await attribute.save();
  // Every category using it (and below) has a new form now.
  for (const categoryId of [...new Set(used.map((u) => idOf(u.category)))]) await templates.bumpVersions(categoryId, { note: `${attribute.name} changed` });
  templates.invalidate();
  return attribute;
}

/** Which categories use an attribute. */
async function usage(id) {
  const attribute = await Attribute.findById(id).lean();
  if (!attribute) throw httpError(404, "Attribute not found.");
  const rows = await CategoryAttribute.find({ attribute: idOf(attribute) }).lean();
  const cats = await Category.find({ _id: { $in: rows.map((r) => idOf(r.category)) } }).select("name slug").lean();
  return { attribute: { ...attribute, id: idOf(attribute) }, categories: cats.map((c) => ({ id: idOf(c), name: c.name, slug: c.slug })) };
}

/** Deletes an attribute no category uses. */
async function remove(id) {
  const attribute = await Attribute.findById(id);
  if (!attribute) throw httpError(404, "Attribute not found.");
  const used = await CategoryAttribute.countDocuments({ attribute: idOf(attribute) });
  if (used) throw httpError(409, `${attribute.name} is used by ${used} categor${used === 1 ? "y" : "ies"}. Remove it from them first, or switch it off.`);
  await Attribute.deleteOne({ _id: attribute._id });
  return { deleted: true };
}

module.exports = { all, create, update, usage, remove };
