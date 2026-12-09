// A product's specification values: checked against its category's resolved
// template (template.service), stored on products.specs, and indexed in
// product_specs so buyer filters run in SQL.
//
// Values by input type (what clients send, what is stored):
//   TEXT, TEXTAREA   "Intel Core i5"
//   NUMBER           3
//   SELECT, COLOR    "8 GB" (one of the options; COLOR also takes "#1a2b3c")
//   MULTI_SELECT     ["4G", "5G"]
//   BOOLEAN          true
//   DATE             "2027-03-31"
//   MEASUREMENT      { value: 6.1, unit: "in" }      ("6.1 in" is read too)
//   DIMENSIONS       { length, width, height, unit }
//   RANGE            { min: 2012, max: 2018 }
const ProductSpec = require("../models/ProductSpec");

const httpError = (statusCode, message, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });
const idOf = (v) => String(v?._id || v?.id || v || "");
const blank = (v) => v === undefined || v === null || (typeof v === "string" && !v.trim()) || (Array.isArray(v) && !v.length);
const clean = (s, max) => String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
const HEX = /^#[0-9a-f]{6}$/i;

// Units that convert to an attribute's base unit (its first unit), so a filter
// on "Weight 1–2 kg" also finds a product entered as 1500 g.
const TO_BASE = { g: { kg: 0.001 }, kg: { g: 1000 }, ml: { L: 0.001 }, L: { ml: 1000 }, cm: { m: 0.01 }, m: { cm: 100 } };
const toBase = (value, unit, base) => (unit === base ? value : TO_BASE[unit]?.[base] !== undefined ? value * TO_BASE[unit][base] : null);

const pickOption = (options, value) => options.find((o) => String(o).toLowerCase() === String(value).trim().toLowerCase());

function measurement(field, raw) {
  let value; let unit;
  if (typeof raw === "object" && raw !== null) ({ value, unit } = raw);
  else {
    const m = String(raw).trim().match(/^(-?\d+(?:[.,]\d+)?)\s*([a-zA-Z"]*)$/);
    if (!m) throw new Error(`enter a number${field.units?.length ? ` in ${field.units.join(" or ")}` : ""}`);
    value = m[1].replace(",", ".");
    unit = m[2] === '"' ? "in" : m[2];
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new Error("enter a number of 0 or more");
  const units = field.units || [];
  const u = unit ? units.find((x) => x.toLowerCase() === String(unit).toLowerCase()) : units[0];
  if (units.length && !u) throw new Error(`choose a unit: ${units.join(", ")}`);
  return { value: n, unit: u || null };
}

/** One value, made canonical, or an Error with a short reason. */
function coerce(field, raw) {
  const options = field.options || [];
  switch (field.inputType) {
    case "TEXT": return clean(raw, 255);
    case "TEXTAREA": return clean(raw, 5000);
    case "NUMBER": {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new Error("enter a number");
      return n;
    }
    case "SELECT": {
      const hit = pickOption(options, raw);
      if (!hit) throw new Error(`choose one of: ${options.join(", ")}`);
      return hit;
    }
    case "COLOR": {
      const hit = pickOption(options, raw);
      if (hit) return hit;
      if (HEX.test(String(raw).trim())) return String(raw).trim().toLowerCase();
      throw new Error(`choose one of: ${options.join(", ")}, or a colour code like #1a2b3c`);
    }
    case "MULTI_SELECT": {
      const list = Array.isArray(raw) ? raw : String(raw).split(",");
      const out = [];
      for (const item of list.map((x) => String(x).trim()).filter(Boolean)) {
        const hit = pickOption(options, item);
        if (!hit) throw new Error(`"${item}" is not a choice. Choose from: ${options.join(", ")}`);
        if (!out.includes(hit)) out.push(hit);
      }
      return out;
    }
    case "BOOLEAN": {
      if (typeof raw === "boolean") return raw;
      const s = String(raw).trim().toLowerCase();
      if (["true", "yes", "1", "on"].includes(s)) return true;
      if (["false", "no", "0", "off"].includes(s)) return false;
      throw new Error("choose yes or no");
    }
    case "DATE": {
      const d = new Date(raw);
      if (Number.isNaN(d.getTime())) throw new Error("enter a date like 2027-03-31");
      return d.toISOString().slice(0, 10);
    }
    case "MEASUREMENT": return measurement(field, raw);
    case "DIMENSIONS": {
      if (typeof raw !== "object" || raw === null) throw new Error("enter length, width and height");
      const units = field.units || [];
      const unit = raw.unit ? units.find((x) => x.toLowerCase() === String(raw.unit).toLowerCase()) : units[0];
      if (units.length && !unit) throw new Error(`choose a unit: ${units.join(", ")}`);
      const out = { unit: unit || null };
      for (const k of ["length", "width", "height"]) {
        const n = Number(raw[k]);
        if (!Number.isFinite(n) || n <= 0) throw new Error("enter length, width and height above 0");
        out[k] = n;
      }
      return out;
    }
    case "RANGE": {
      if (typeof raw !== "object" || raw === null) throw new Error("enter a lowest and highest value");
      const min = Number(raw.min); const max = Number(raw.max);
      if (!Number.isFinite(min) || !Number.isFinite(max)) throw new Error("enter a lowest and highest value");
      if (min > max) throw new Error("the lowest value is above the highest");
      return { min, max };
    }
    default: throw new Error("this field can't be filled in");
  }
}

/**
 * Checks `input` ({ slug: value }) against the template's fields.
 * Returns { specs, errors: [{ field, message }] }. Empty values are dropped.
 * With `requireAll`, required fields that are missing are errors.
 */
function validate(fields, input = {}, { requireAll = false } = {}) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return { specs: {}, errors: [{ field: null, message: "Send the specifications as { field: value }." }] };
  }
  const bySlug = new Map(fields.map((f) => [f.slug, f]));
  const specs = {};
  const errors = [];
  for (const [slug, raw] of Object.entries(input)) {
    const field = bySlug.get(slug);
    if (!field) { errors.push({ field: slug, message: `"${slug}" is not a specification of this category.` }); continue; }
    if (blank(raw)) continue;
    try {
      const value = coerce(field, raw);
      if (!blank(value)) specs[slug] = value;
    } catch (e) {
      errors.push({ field: slug, message: `${field.name}: ${e.message}.` });
    }
  }
  if (requireAll) {
    for (const f of fields) if (f.required && blank(specs[f.slug])) errors.push({ field: f.slug, message: `${f.name} is required.` });
  }
  return { specs, errors };
}

/** Throws a 400 listing every problem, or returns the clean specs. */
function assertValid(fields, input, options) {
  const { specs, errors } = validate(fields, input, options);
  if (errors.length) throw httpError(400, errors.map((e) => e.message).join(" "), { errors });
  return specs;
}

/** Specs whose fields still exist in `fields` (kept when a product moves category). */
function keepCompatible(fields, specs = {}) {
  const { specs: kept } = validate(fields, Object.fromEntries(Object.entries(specs || {}).filter(([slug]) => fields.some((f) => f.slug === slug))));
  return kept;
}

/** The old fixed attributes (brand, colour, size, material, weight, capacity, model) as specs where they fit the template. */
function fromLegacy(fields, product = {}) {
  const attrs = { ...(product.attributes || {}), brand: product.brand };
  const guesses = {
    brand: attrs.brand, model: attrs.model, color: attrs.color, material: attrs.material,
    weight: attrs.weight, capacity: attrs.capacity, "clothing-size": attrs.size, "shoe-size": attrs.size,
  };
  const out = {};
  for (const [slug, raw] of Object.entries(guesses)) {
    const field = fields.find((f) => f.slug === slug);
    if (!field || blank(raw)) continue;
    try { out[slug] = coerce(field, raw); } catch { /* doesn't fit: left for the seller */ }
  }
  return out;
}

/** Filter-index rows for one product. */
function indexRows(productId, fields, specs = {}) {
  const rows = [];
  for (const f of fields) {
    const v = specs[f.slug];
    if (blank(v) || !(f.filterable || f.searchable || f.comparable)) continue;
    const base = { product: productId, attribute: f.attributeId, attributeSlug: f.slug };
    switch (f.inputType) {
      case "MULTI_SELECT": v.forEach((x) => rows.push({ ...base, valueText: String(x).slice(0, 255) })); break;
      case "NUMBER": rows.push({ ...base, valueNumber: v, valueText: String(v) }); break;
      case "BOOLEAN": rows.push({ ...base, valueText: v ? "Yes" : "No" }); break;
      case "MEASUREMENT": {
        const baseUnit = f.units?.[0] || v.unit;
        const n = toBase(v.value, v.unit, baseUnit);
        rows.push({ ...base, valueNumber: n ?? v.value, unit: n === null ? v.unit : baseUnit, valueText: `${v.value} ${v.unit || ""}`.trim() });
        break;
      }
      case "RANGE": rows.push({ ...base, valueNumber: v.min, valueText: `${v.min}–${v.max}` }); break;
      case "DIMENSIONS": rows.push({ ...base, valueText: `${v.length} × ${v.width} × ${v.height} ${v.unit || ""}`.trim() }); break;
      default: rows.push({ ...base, valueText: String(v).slice(0, 255) });
    }
  }
  return rows;
}

/** Replaces a product's filter-index rows. */
async function writeIndex(productId, fields, specs) {
  const id = idOf(productId);
  await ProductSpec.deleteMany({ product: id });
  const rows = indexRows(id, fields, specs);
  for (const row of rows) await ProductSpec.create(row);
  return rows.length;
}

// Variant option names people type for a template attribute ("Colour", "Size").
const ALIASES = { colour: "color", couleur: "color" };
/** The variation attribute an option name means, if any. */
function fieldForOption(fields, key) {
  const k = ALIASES[String(key).toLowerCase()] || String(key).toLowerCase();
  return fields.find((f) => f.slug === k || f.name.toLowerCase() === k || f.slug.split("-").pop() === k || f.name.toLowerCase().split(" ").pop() === `${k}s`);
}

/**
 * Rebuilds a product's filter rows from its specifications and its variants:
 * a laptop sold in 8 GB and 16 GB is found by either RAM filter.
 */
async function reindex(productOrId) {
  const Product = require("../models/Product");
  const ProductVariant = require("../models/ProductVariant");
  const product = productOrId?.category !== undefined && productOrId?.specs !== undefined ? productOrId : await Product.findById(idOf(productOrId)).select("category specs").lean();
  if (!product?.category) return 0;
  const template = await require("./template.service").resolve(idOf(product.category)).catch(() => null);
  if (!template) return 0;
  const fields = template.fields;
  const rows = indexRows(idOf(product), fields, product.specs || {});
  const variants = await ProductVariant.find({ product: idOf(product) }).select("options stockQuantity").lean();
  const seen = new Set(rows.map((r) => `${r.attributeSlug}|${String(r.valueText).toLowerCase()}`));
  for (const v of variants) {
    for (const [name, value] of Object.entries(v.options || {})) {
      const f = fieldForOption(fields.filter((x) => x.variation), name);
      if (!f || blank(value)) continue;
      const key = `${f.slug}|${String(value).toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let valueNumber = null;
      if (f.inputType === "MEASUREMENT" || f.inputType === "NUMBER") { try { const m = coerce(f, value); valueNumber = typeof m === "number" ? m : toBase(m.value, m.unit, f.units?.[0] || m.unit) ?? m.value; } catch { /* not a number */ } }
      rows.push({ product: idOf(product), attribute: f.attributeId, attributeSlug: f.slug, valueText: String(value).slice(0, 255), valueNumber });
    }
  }
  await ProductSpec.deleteMany({ product: idOf(product) });
  for (const row of rows) await ProductSpec.create(row);
  return rows.length;
}

/** A value as people read it: "6.1 in", "4G, 5G", "Yes". */
function display(field, v) {
  if (blank(v)) return "";
  switch (field.inputType) {
    case "MULTI_SELECT": return v.join(", ");
    case "BOOLEAN": return v ? "Yes" : "No";
    case "MEASUREMENT": return `${v.value} ${v.unit || ""}`.trim();
    case "DIMENSIONS": return `${v.length} × ${v.width} × ${v.height} ${v.unit || ""}`.trim();
    case "RANGE": return v.min === v.max ? String(v.min) : `${v.min}–${v.max}`;
    default: return String(v);
  }
}

/** [{ slug, name, value, display }] in template order, for product pages and comparison. */
function present(fields, specs = {}) {
  return fields.filter((f) => !blank(specs?.[f.slug])).map((f) => ({ slug: f.slug, name: f.name, value: specs[f.slug], display: display(f, specs[f.slug]), comparable: f.comparable }));
}

module.exports = { reindex, fieldForOption, validate, assertValid, keepCompatible, fromLegacy, indexRows, writeIndex, display, present, coerce };
