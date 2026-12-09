"use strict";

// Dynamic categories, attributes and specification templates.
//
//   categories            + isSystem, metaTitle, metaDescription, templateVersion,
//                           mergedIntoId (a merged or legacy category points at its successor)
//   attributes              reusable definitions: input type, options, units, flags
//   category_attributes     a category's own template fields (children inherit them)
//   category_template_versions  the resolved template each time it changes
//   product_specs           one row per product and value, indexed for filters
//   products              + specs (JSON), templateVersion, specsReview
//   category_requests       sellers ask Ikiguzi for a category
//   seller_collections      a seller's own groupings (not marketplace categories)
//
// Only adds tables, columns and indexes; nothing existing is changed or dropped.
module.exports = {
  async up(queryInterface, Sequelize) {
    const S = Sequelize;
    const id = { type: S.CHAR(24), primaryKey: true, allowNull: false };
    const ref = (allowNull = true) => ({ type: S.CHAR(24), allowNull });
    const now = { type: S.DATE, allowNull: false, defaultValue: S.literal("CURRENT_TIMESTAMP") };
    const stamps = { createdAt: now, updatedAt: now };
    const flag = (def) => ({ type: S.BOOLEAN, allowNull: false, defaultValue: def });

    await queryInterface.addColumn("categories", "isSystem", flag(false));
    await queryInterface.addColumn("categories", "metaTitle", { type: S.STRING(160), allowNull: true });
    await queryInterface.addColumn("categories", "metaDescription", { type: S.STRING(320), allowNull: true });
    await queryInterface.addColumn("categories", "templateVersion", { type: S.INTEGER, allowNull: false, defaultValue: 1 });
    await queryInterface.addColumn("categories", "mergedIntoId", ref());

    await queryInterface.createTable("attributes", {
      id,
      name: { type: S.STRING(120), allowNull: false },
      slug: { type: S.STRING(80), allowNull: false, unique: true },
      description: { type: S.TEXT, allowNull: true },
      inputType: { type: S.ENUM("TEXT", "TEXTAREA", "NUMBER", "SELECT", "MULTI_SELECT", "BOOLEAN", "DATE", "COLOR", "MEASUREMENT", "DIMENSIONS", "RANGE"), allowNull: false },
      options: { type: S.JSON, allowNull: true },
      units: { type: S.JSON, allowNull: true },
      defaultValue: { type: S.JSON, allowNull: true },
      filterable: flag(false),
      searchable: flag(false),
      comparable: flag(false),
      variation: flag(false),
      active: flag(true),
      isSystem: flag(false),
      ...stamps,
    });

    await queryInterface.createTable("category_attributes", {
      id,
      categoryId: { ...ref(false), references: { model: "categories", key: "id" }, onDelete: "CASCADE" },
      attributeId: { ...ref(false), references: { model: "attributes", key: "id" }, onDelete: "CASCADE" },
      required: flag(false),
      position: { type: S.INTEGER, allowNull: false, defaultValue: 0 },
      // true: switches off a field this category would inherit from a parent.
      disabled: flag(false),
      // Per-category changes: { label, options, units, filterable, comparable, searchable, variation }.
      overrides: { type: S.JSON, allowNull: true },
      ...stamps,
    });
    await queryInterface.addIndex("category_attributes", ["categoryId", "attributeId"], { unique: true });
    await queryInterface.addIndex("category_attributes", ["attributeId"]);

    await queryInterface.createTable("category_template_versions", {
      id,
      categoryId: { ...ref(false), references: { model: "categories", key: "id" }, onDelete: "CASCADE" },
      version: { type: S.INTEGER, allowNull: false },
      fields: { type: S.JSON, allowNull: true },
      changedById: ref(),
      note: { type: S.STRING(300), allowNull: true },
      ...stamps,
    });
    await queryInterface.addIndex("category_template_versions", ["categoryId", "version"], { unique: true });

    await queryInterface.createTable("product_specs", {
      id,
      productId: { ...ref(false), references: { model: "products", key: "id" }, onDelete: "CASCADE" },
      attributeId: ref(false),
      attributeSlug: { type: S.STRING(80), allowNull: false },
      valueText: { type: S.STRING(255), allowNull: true },
      valueNumber: { type: S.DOUBLE, allowNull: true },
      unit: { type: S.STRING(16), allowNull: true },
      ...stamps,
    });
    await queryInterface.addIndex("product_specs", ["productId"]);
    await queryInterface.addIndex("product_specs", ["attributeSlug", "valueText"]);
    await queryInterface.addIndex("product_specs", ["attributeSlug", "valueNumber"]);

    await queryInterface.addColumn("products", "specs", { type: S.JSON, allowNull: true });
    await queryInterface.addColumn("products", "templateVersion", { type: S.INTEGER, allowNull: true });
    await queryInterface.addColumn("products", "specsReview", flag(false));

    await queryInterface.createTable("category_requests", {
      id,
      requesterId: { ...ref(false), references: { model: "users", key: "id" }, onDelete: "CASCADE" },
      requesterRole: { type: S.STRING(30), allowNull: false },
      name: { type: S.STRING(120), allowNull: false },
      slug: { type: S.STRING(190), allowNull: false },
      parentId: ref(),
      description: { type: S.TEXT, allowNull: true },
      reason: { type: S.TEXT, allowNull: true },
      status: { type: S.ENUM("PENDING", "UNDER_REVIEW", "APPROVED", "REJECTED", "MERGED"), allowNull: false, defaultValue: "PENDING" },
      categoryId: ref(),
      reviewerId: ref(),
      reviewNote: { type: S.TEXT, allowNull: true },
      reviewedAt: { type: S.DATE, allowNull: true },
      ...stamps,
    });
    for (const col of ["status", "requesterId", "slug"]) await queryInterface.addIndex("category_requests", [col]);

    await queryInterface.createTable("seller_collections", {
      id,
      vendorId: { ...ref(false), references: { model: "users", key: "id" }, onDelete: "CASCADE" },
      name: { type: S.STRING(80), allowNull: false },
      slug: { type: S.STRING(100), allowNull: false },
      description: { type: S.STRING(500), allowNull: true },
      products: { type: S.JSON, allowNull: true },
      visible: flag(true),
      position: { type: S.INTEGER, allowNull: false, defaultValue: 0 },
      ...stamps,
    });
    await queryInterface.addIndex("seller_collections", ["vendorId", "slug"], { unique: true });
  },

  async down(queryInterface) {
    await queryInterface.dropTable("seller_collections");
    await queryInterface.dropTable("category_requests");
    for (const col of ["specsReview", "templateVersion", "specs"]) await queryInterface.removeColumn("products", col);
    await queryInterface.dropTable("product_specs");
    await queryInterface.dropTable("category_template_versions");
    await queryInterface.dropTable("category_attributes");
    await queryInterface.dropTable("attributes");
    for (const col of ["mergedIntoId", "templateVersion", "metaDescription", "metaTitle", "isSystem"]) await queryInterface.removeColumn("categories", col);
  },
};
