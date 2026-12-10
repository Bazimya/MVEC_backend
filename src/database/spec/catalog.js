// Dynamic categories: attributes, category templates, product specification
// values, category requests and seller collections (migration
// 20261209000100-category-attributes). Services: attribute, template,
// productSpec, categoryRequest, collection.
const { ref, str, text, int, num, bool, date, en, json } = require("./fields");

const INPUT_TYPES = ["TEXT", "TEXTAREA", "NUMBER", "SELECT", "MULTI_SELECT", "BOOLEAN", "DATE", "COLOR", "MEASUREMENT", "DIMENSIONS", "RANGE"];

module.exports = [
  {
    // A reusable field: RAM, Brand, Screen Size…
    model: "Attribute", table: "attributes", collection: "attributes",
    fields: {
      name: str({ len: 120, required: true }),
      slug: str({ len: 80, required: true, unique: true }),
      description: text(),
      inputType: en(INPUT_TYPES, { required: true }),
      options: json([]), // SELECT, MULTI_SELECT, COLOR
      units: json([]), // MEASUREMENT, DIMENSIONS: the first is the base unit
      defaultValue: json(null),
      filterable: bool(false),
      searchable: bool(false),
      comparable: bool(false),
      variation: bool(false),
      active: bool(true),
      isSystem: bool(false),
    },
  },
  {
    // One field of a category's own template. Children inherit it.
    model: "CategoryAttribute", table: "category_attributes", collection: "categoryattributes",
    fields: {
      category: ref("categories", { required: true, onDelete: "CASCADE" }),
      attribute: ref("attributes", { required: true, onDelete: "CASCADE", index: true }),
      required: bool(false),
      position: int({ required: true, default: 0 }),
      disabled: bool(false), // switches off an inherited field here and below
      overrides: json({}), // { label, options, units, filterable, comparable, searchable, variation }
    },
    indexes: [{ fields: ["categoryId", "attributeId"], unique: true }],
  },
  {
    // The resolved template each time a category's template changed.
    model: "CategoryTemplateVersion", table: "category_template_versions", collection: "categorytemplateversions",
    fields: {
      category: ref("categories", { required: true, onDelete: "CASCADE" }),
      version: int({ required: true }),
      fields: json([]),
      changedBy: ref("users", { fk: false }),
      note: str({ len: 300 }),
    },
    indexes: [{ fields: ["categoryId", "version"], unique: true }],
  },
  {
    // Filter index: one row per product and value (a multi-select has one per choice).
    model: "ProductSpec", table: "product_specs", collection: "productspecs",
    fields: {
      product: ref("products", { required: true, onDelete: "CASCADE", index: true }),
      attribute: ref("attributes", { required: true, fk: false }),
      attributeSlug: str({ len: 80, required: true }),
      valueText: str({ len: 255 }),
      valueNumber: num(), // in the attribute's base unit
      unit: str({ len: 16 }),
    },
  },
  {
    model: "CategoryRequest", table: "category_requests", collection: "categoryrequests",
    fields: {
      requester: ref("users", { required: true, onDelete: "CASCADE", index: true }),
      requesterRole: str({ len: 30, required: true }),
      name: str({ len: 120, required: true }),
      slug: str({ len: 190, required: true, index: true }),
      parent: ref("categories", { fk: false }),
      description: text(),
      reason: text(),
      status: en(["PENDING", "UNDER_REVIEW", "APPROVED", "REJECTED", "MERGED"], { default: "PENDING", required: true, index: true }),
      category: ref("categories", { fk: false }), // what it became (approved or merged into)
      reviewer: ref("users", { fk: false }),
      reviewNote: text(),
      reviewedAt: date(),
    },
  },
  {
    // A seller's own grouping (Summer Collection, Clearance…). Never a marketplace category.
    model: "SellerCollection", table: "seller_collections", collection: "sellercollections",
    fields: {
      vendor: ref("users", { required: true, onDelete: "CASCADE" }),
      name: str({ len: 80, required: true }),
      slug: str({ len: 100, required: true }),
      description: str({ len: 500 }),
      products: json([]), // product ids, in the seller's order
      visible: bool(true),
      position: int({ required: true, default: 0 }),
    },
    indexes: [{ fields: ["vendorId", "slug"], unique: true }],
  },
];

module.exports.INPUT_TYPES = INPUT_TYPES;
