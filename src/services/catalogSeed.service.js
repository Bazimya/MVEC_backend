// Writes the default category library, attributes and templates
// (database/catalogDefaults.js) and maps categories that existed before it.
//
// Idempotent: safe to run any number of times.
//   - Categories are matched by slug (or by name under the same parent), so a
//     second run creates nothing new. An existing category is never renamed,
//     moved or switched back on: once seeded, the admin owns it.
//   - Attributes are matched by slug and never overwritten.
//   - A category's default template is written only if it has never had one
//     (no fields and no recorded template version), so fields an admin removed
//     are not added back.
//   - Legacy categories (not from the library) whose name matches LEGACY_MAP
//     hand their products, subcategories and name references to the library
//     category and are kept, inactive, pointing at it (mergedIntoId). Nothing
//     is deleted, and order history is not touched.
//
// Plain SQL through the given Sequelize instance, so it runs inside a
// migration (queryInterface.sequelize) and from `npm run catalog:seed`.
const { CATEGORIES, ATTRIBUTES, TEMPLATES, LEGACY_MAP } = require("../database/catalogDefaults");
const { newId } = require("../database/objectId");

const slugify = (s) => String(s).trim().toLowerCase().replace(/&/g, " ").replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
const norm = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");

async function seedCatalog(sequelize, { log = () => {} } = {}) {
  const rows = async (sql, replacements = []) => (await sequelize.query(sql, { replacements }))[0];
  const run = (sql, replacements = []) => sequelize.query(sql, { replacements });
  const report = { categoriesCreated: 0, attributesCreated: 0, templatesCreated: 0, legacyMapped: [], legacyUnmapped: [], productsMoved: 0 };

  // ── Categories ────────────────────────────────────────────────────────────
  const idByPath = new Map(); // "Group" or "Group/Sub" -> id
  async function ensureCategory(name, parentId, parentSlug, position) {
    const slug = parentSlug ? `${parentSlug}-${slugify(name)}` : slugify(name);
    const [found] = await rows(
      parentId
        ? "SELECT id, slug FROM categories WHERE slug = ? OR (name = ? AND parentId = ?) ORDER BY (slug = ?) DESC LIMIT 1"
        : "SELECT id, slug FROM categories WHERE slug = ? OR (name = ? AND parentId IS NULL) ORDER BY (slug = ?) DESC LIMIT 1",
      parentId ? [slug, name, parentId, slug] : [slug, name, slug],
    );
    if (found) {
      await run("UPDATE categories SET isSystem = 1 WHERE id = ? AND isSystem = 0", [found.id]);
      return { id: found.id, slug: found.slug };
    }
    const id = newId();
    await run(
      "INSERT INTO categories (id, name, slug, parentId, description, sortOrder, active, isSystem, templateVersion, createdAt, updatedAt) VALUES (?, ?, ?, ?, NULL, ?, 1, 1, 1, NOW(3), NOW(3))",
      [id, name, slug, parentId, position],
    );
    report.categoriesCreated += 1;
    return { id, slug };
  }
  for (const [g, [group, subs]] of CATEGORIES.entries()) {
    const top = await ensureCategory(group, null, null, g);
    idByPath.set(group, top.id);
    for (const [s, sub] of subs.entries()) {
      const child = await ensureCategory(sub, top.id, top.slug, s);
      idByPath.set(`${group}/${sub}`, child.id);
    }
  }

  // ── Attributes ────────────────────────────────────────────────────────────
  const attrId = new Map();
  for (const a of ATTRIBUTES) {
    const [found] = await rows("SELECT id FROM attributes WHERE slug = ?", [a.slug]);
    if (found) { attrId.set(a.slug, found.id); continue; }
    const id = newId();
    await run(
      `INSERT INTO attributes (id, name, slug, description, inputType, options, units, defaultValue, filterable, searchable, comparable, variation, active, isSystem, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 1, 1, NOW(3), NOW(3))`,
      [id, a.name, a.slug, a.description || null, a.inputType, JSON.stringify(a.options), JSON.stringify(a.units), a.filterable, a.searchable, a.comparable, a.variation],
    );
    attrId.set(a.slug, id);
    report.attributesCreated += 1;
  }

  // ── Default templates ─────────────────────────────────────────────────────
  for (const tpl of TEMPLATES) {
    const categoryId = idByPath.get(tpl.path.join("/"));
    if (!categoryId) continue;
    const [{ n: fields }] = await rows("SELECT COUNT(*) AS n FROM category_attributes WHERE categoryId = ?", [categoryId]);
    const [{ n: versions }] = await rows("SELECT COUNT(*) AS n FROM category_template_versions WHERE categoryId = ?", [categoryId]);
    if (Number(fields) || Number(versions)) continue;
    for (const [position, [slug, required]] of tpl.fields.entries()) {
      await run(
        "INSERT INTO category_attributes (id, categoryId, attributeId, required, position, disabled, overrides, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, NULL, NOW(3), NOW(3))",
        [newId(), categoryId, attrId.get(slug), required ? 1 : 0, position],
      );
    }
    await run(
      "INSERT INTO category_template_versions (id, categoryId, version, fields, changedById, note, createdAt, updatedAt) VALUES (?, ?, 1, ?, NULL, ?, NOW(3), NOW(3))",
      [newId(), categoryId, JSON.stringify(tpl.fields.map(([slug, required]) => ({ slug, required }))), "Default template"],
    );
    report.templatesCreated += 1;
  }

  // ── Legacy categories ─────────────────────────────────────────────────────
  const legacy = await rows("SELECT id, name, parentId FROM categories WHERE isSystem = 0 AND mergedIntoId IS NULL");
  for (const cat of legacy) {
    const path = LEGACY_MAP[norm(cat.name)];
    const target = path && idByPath.get(path.join("/"));
    if (!target || target === cat.id) { report.legacyUnmapped.push(cat.name); continue; }
    const [{ name: targetName }] = await rows("SELECT name FROM categories WHERE id = ?", [target]);
    const [moved] = await run("UPDATE products SET categoryId = ?, specsReview = 1 WHERE categoryId = ?", [target, cat.id]);
    report.productsMoved += Number(moved?.affectedRows ?? moved?.changedRows ?? 0) || 0;
    await run("UPDATE categories SET parentId = ? WHERE parentId = ?", [target, cat.id]);
    await run("UPDATE commission_rules SET targetCategoryId = ? WHERE targetCategoryId = ?", [target, cat.id]);
    await run("UPDATE promotions SET categoryId = ? WHERE categoryId = ?", [target, cat.id]);
    // Names that pick a seller's default category (onboarding, supplier products).
    for (const table of ["users", "vendors", "suppliers", "wholesale_products"]) {
      await run(`UPDATE ${table} SET category = ? WHERE category = ?`, [targetName, cat.name]);
    }
    await run("UPDATE categories SET mergedIntoId = ?, active = 0 WHERE id = ?", [target, cat.id]);
    report.legacyMapped.push(`${cat.name} → ${targetName}`);
  }

  log(report);
  return report;
}

module.exports = { seedCatalog, slugify };
