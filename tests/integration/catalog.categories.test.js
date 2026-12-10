require("../helpers/jest-shim"); // Jest-style API on node:test
const db = require("../helpers/mysql"); // MySQL test database (first, before models)
const request = require("supertest");
const jwt = require("jsonwebtoken");
const express = require("express");
const User = require("../../src/models/User");
const Vendor = require("../../src/models/Vendor");
const Store = require("../../src/models/Store");
const Product = require("../../src/models/Product");
const ProductVariant = require("../../src/models/ProductVariant");
const ProductSpec = require("../../src/models/ProductSpec");
const Category = require("../../src/models/Category");
const Attribute = require("../../src/models/Attribute");
const CategoryTemplateVersion = require("../../src/models/CategoryTemplateVersion");
const Notification = require("../../src/models/Notification");
const { seedCatalog } = require("../../src/services/catalogSeed.service");
const templates = require("../../src/services/template.service");

jest.setTimeout(180000);

// Dynamic categories: the seeded library, admin management, attributes,
// templates with inheritance, product specifications, variations, category
// requests, seller collections and data health.
describe("Dynamic categories and specifications", () => {
  let app;
  let seller, otherSeller, buyer, admin, store;
  const tokens = {};
  const secret = "catalog_categories_secret";
  const as = (who) => ({ Authorization: `Bearer ${tokens[who]}` });
  const cat = async (...path) => {
    let parent = null;
    let found = null;
    for (const name of path) {
      found = await Category.findOne({ name, parentId: parent }).lean();
      parent = found?._id || null;
    }
    return found;
  };

  beforeAll(async () => {
    process.env.JWT_SECRET = secret;
    delete process.env.PAYPACK_CLIENT_ID;
    await db.setup();
    app = express();
    app.use(express.json());
    app.use("/api/categories", require("../../src/routes/category.routes"));
    const catalog = require("../../src/routes/catalog.routes");
    app.use("/api/attributes", catalog.attributeRouter);
    app.use("/api/category-requests", catalog.requestRouter);
    app.use("/api/collections", catalog.collectionRouter);
    app.use("/api/products", require("../../src/routes/product.routes"));
    app.use("/api/orders", require("../../src/routes/order.routes"));
  });

  afterAll(async () => {
    await db.close();
  });

  const people = async () => {
    const make = (name, role, n) => User.create({ Fullname: name, companyName: name, email: `${role}${n}@example.com`, password: "password123", phone: `07880009${String(n).padStart(2, "0")}`, gender: "male", role, isOnboarded: true, category: role === "vendor" ? "Smart phones" : "" });
    seller = await make("Kigali Tech", "vendor", 1);
    otherSeller = await make("Huye Shop", "vendor", 2);
    buyer = await make("Aline Buyer", "buyer", 3);
    admin = await make("Admin", "super_admin", 4);
    for (const [u, n] of [[seller, 1], [otherSeller, 2]]) {
      await Vendor.create({ user: u._id, businessName: u.companyName, phone: `078800090${n}`, email: `shop${n}@example.com`, description: "A shop.", logoUrl: "/l.png", category: "Electronics", location: "Kigali", verificationStatus: "VERIFIED" });
    }
    store = await Store.create({ vendor: seller._id, isPrimary: true, storeName: "Kigali Tech", slug: "kigali-tech", contactEmail: "shop1@example.com", contactPhone: "0788000901", status: "ACTIVE" });
    for (const [k, u] of Object.entries({ seller, otherSeller, buyer, admin })) tokens[k] = jwt.sign({ userId: u._id }, secret);
  };

  beforeEach(async () => {
    await db.reset();
    templates.invalidate();
    await people();
    await seedCatalog(db.sequelize);
  });

  const newProduct = (category, extra = {}) => request(app).post("/api/products").set(as("seller")).send({
    name: "Item", description: "A good item.", price: 100000, stockQuantity: 5, mainImage: "/i.png", category: String(category._id || category), ...extra,
  });
  const phoneSpecs = { brand: "Samsung", model: "Galaxy A15", condition: "new", ram: "4 gb", storage: "128 GB", "battery-capacity": "5000 mAh", "screen-size": { value: 6.5, unit: "in" }, network: ["4G", "5g"], color: "black" };

  describe("the default library", () => {
    test("18 groups with their subcategories, attributes and templates; running the seed again adds nothing", async () => {
      expect(await Category.countDocuments({ parentId: null, isSystem: true })).toBe(18);
      expect(await Category.countDocuments({ isSystem: true })).toBe(167);
      const again = await seedCatalog(db.sequelize);
      expect([again.categoriesCreated, again.attributesCreated, again.templatesCreated]).toEqual([0, 0, 0]);
      expect(await Category.countDocuments({})).toBe(167);
      const tree = (await request(app).get("/api/categories?tree=true")).body.categories;
      expect(tree.find((c) => c.name === "Electronics & Technology").children).toHaveLength(12);
    });

    test("a phone's form inherits Brand, Model and Condition from Electronics and adds its own fields; a laptop's differs", async () => {
      const phone = await cat("Electronics & Technology", "Mobile Phones & Accessories");
      const t = (await request(app).get(`/api/categories/${phone.slug}/template`)).body;
      expect(t.path.map((p) => p.name)).toEqual(["Electronics & Technology", "Mobile Phones & Accessories"]);
      expect(t.fields.map((f) => f.slug)).toEqual(["brand", "model", "condition", "ram", "storage", "battery-capacity", "screen-size", "operating-system", "network", "camera", "color"]);
      const brand = t.fields.find((f) => f.slug === "brand");
      expect([brand.required, brand.inheritedFrom.name]).toEqual([true, "Electronics & Technology"]);
      const laptop = await cat("Electronics & Technology", "Laptops & Computers");
      const lt = (await request(app).get(`/api/categories/${laptop._id}/template`)).body;
      expect(lt.fields.filter((f) => f.required).map((f) => f.slug)).toEqual(["brand", "condition", "processor", "ram", "storage", "screen-size"]);
      expect(lt.fields.some((f) => f.slug === "network")).toBe(false);
      const shoes = (await request(app).get(`/api/categories/${(await cat("Shoes & Footwear", "Sneakers"))._id}/template`)).body;
      expect(shoes.fields.map((f) => f.slug)).toContain("shoe-size");
      expect(shoes.fields.map((f) => f.slug)).not.toContain("ram");
    });

    test("old categories are mapped: products, names and children move, the old one stays switched off", async () => {
      await db.reset();
      await people();
      const old = await Category.create({ name: "Smart phones", slug: "smart-phones" });
      const custom = await Category.create({ name: "Handmade soap", slug: "handmade-soap" });
      const p = await Product.create({ vendor: seller._id, category: old._id, name: "Old phone", description: "x", price: 5000, stockQuantity: 1, status: "ACTIVE", brand: "Tecno", media: { mainImage: "/p.png", gallery: [] } });
      const report = await seedCatalog(db.sequelize);
      expect(report.legacyMapped).toEqual(["Smart phones → Mobile Phones & Accessories"]);
      expect(report.legacyUnmapped).toEqual(["Handmade soap"]);
      const target = await cat("Electronics & Technology", "Mobile Phones & Accessories");
      const moved = await Product.findById(p._id);
      expect([String(moved.category), moved.specsReview]).toEqual([String(target._id), true]);
      const kept = await Category.findById(old._id);
      expect([kept.active, String(kept.mergedIntoId)]).toEqual([false, String(target._id)]);
      expect((await User.findById(seller._id)).category).toBe("Mobile Phones & Accessories");
      expect((await Category.findById(custom._id)).active).toBe(true);
      // Data health lists both, and re-checking fills the old brand in as a specification.
      const health = (await request(app).get("/api/categories/admin/health").set(as("admin"))).body;
      const legacy = health.legacyCategories.map((c) => [c.name, c.mergedInto]);
      expect(legacy).toContain(["Smart phones", "Mobile Phones & Accessories"]);
      expect(legacy).toContain(["Handmade soap", null]);
      expect(health.counts.needsReview).toBe(1);
      await request(app).post("/api/categories/admin/revalidate").set(as("admin"));
      const checked = await Product.findById(p._id);
      expect(checked.specs.brand).toBe("Tecno");
      expect(checked.specsReview).toBe(true); // condition is still missing
    });
  });

  describe("managing categories", () => {
    test("nested levels, unique names, no loops, moving, switching off keeps products", async () => {
      const laptops = await cat("Electronics & Technology", "Laptops & Computers");
      const gaming = await request(app).post("/api/categories").set(as("admin")).send({ name: "Gaming Laptops", parentId: String(laptops._id) });
      expect(gaming.status).toBe(201);
      const deep = await request(app).post("/api/categories").set(as("admin")).send({ name: "RTX Laptops", parentId: gaming.body.category.id });
      expect(deep.status).toBe(201);
      expect((await request(app).post("/api/categories").set(as("admin")).send({ name: "Gaming laptops", parentId: String(laptops._id) })).status).toBe(409);
      // A category can't move under itself or its own descendant.
      expect((await request(app).patch(`/api/categories/${gaming.body.category.id}`).set(as("admin")).send({ parentId: deep.body.category.id })).status).toBe(422);
      expect((await request(app).patch(`/api/categories/${gaming.body.category.id}`).set(as("admin")).send({ parentId: gaming.body.category.id })).status).toBe(422);
      // Its form follows its parents.
      const form = (await request(app).get(`/api/categories/${deep.body.category.id}/template`)).body;
      expect(form.path).toHaveLength(4);
      expect(form.fields.map((f) => f.slug)).toContain("processor");
      // Moving it under Desktops changes what it inherits.
      const desktops = await cat("Electronics & Technology", "Desktop PCs & Components");
      const moved = await request(app).patch(`/api/categories/${gaming.body.category.id}`).set(as("admin")).send({ parentId: String(desktops._id) });
      expect(moved.status).toBe(200);
      expect(moved.body.category.slug).toMatch(/^electronics-technology-desktop-pcs-components-gaming-laptops$/);
      expect((await request(app).get(`/api/categories/${deep.body.category.id}/template`)).body.fields.map((f) => f.slug)).toContain("motherboard");

      const created = await newProduct(deep.body.category.id, { specs: { brand: "MSI", condition: "New" } });
      expect(created.status).toBe(201);
      expect((await request(app).patch(`/api/categories/${deep.body.category.id}`).set(as("admin")).send({ active: false })).status).toBe(200);
      expect(await Product.exists({ _id: created.body.product._id })).toBeTruthy();
      expect((await request(app).delete(`/api/categories/${deep.body.category.id}`).set(as("admin"))).status).toBe(409);
      // Products can't be put in a switched-off category.
      expect((await newProduct(deep.body.category.id)).status).toBe(400);
      // Sellers can't edit the tree.
      expect((await request(app).patch(`/api/categories/${gaming.body.category.id}`).set(as("seller")).send({ name: "Mine" })).status).toBe(403);
      const usage = (await request(app).get(`/api/categories/${gaming.body.category.id}/usage`).set(as("admin"))).body;
      expect([usage.products, usage.sellers, usage.subcategories]).toEqual([1, 1, 1]);
    });

    test("merging moves products and subcategories, and the old category points at the new one", async () => {
      const a = (await request(app).post("/api/categories").set(as("admin")).send({ name: "Cellphones" })).body.category;
      const sub = (await request(app).post("/api/categories").set(as("admin")).send({ name: "Old cellphones", parentId: a.id })).body.category;
      const p = await Product.create({ vendor: seller._id, category: a.id, name: "Phone", description: "x", price: 5000, stockQuantity: 1, status: "ACTIVE", media: { mainImage: "/p.png", gallery: [] } });
      const target = await cat("Electronics & Technology", "Mobile Phones & Accessories");
      const merged = await request(app).post(`/api/categories/${a.id}/merge`).set(as("admin")).send({ targetId: String(target._id) });
      expect(merged.status).toBe(200);
      expect([merged.body.productsMoved, merged.body.subcategoriesMoved]).toEqual([1, 1]);
      expect(String((await Product.findById(p._id)).category)).toBe(String(target._id));
      expect(String((await Category.findById(sub.id)).parentId)).toBe(String(target._id));
      const refused = await newProduct(a.id);
      expect([refused.status, refused.body.message]).toEqual([400, "Cellphones is now part of Mobile Phones & Accessories. Choose Mobile Phones & Accessories."]);
    });
  });

  describe("attributes and templates", () => {
    test("attributes need their options or units; one in use keeps its input type and can't be deleted", async () => {
      expect((await request(app).post("/api/attributes").set(as("admin")).send({ name: "Lens Mount", inputType: "SELECT" })).status).toBe(400);
      expect((await request(app).post("/api/attributes").set(as("admin")).send({ name: "Zoom", inputType: "MEASUREMENT" })).status).toBe(400);
      const mount = await request(app).post("/api/attributes").set(as("admin")).send({ name: "Lens Mount", inputType: "SELECT", options: ["Canon EF", "Sony E", "Nikon Z"], filterable: true, variation: true });
      expect([mount.status, mount.body.attribute.slug]).toEqual([201, "lens-mount"]);
      expect((await request(app).post("/api/attributes").set(as("admin")).send({ name: "Lens mount", inputType: "TEXT" })).status).toBe(409);
      expect((await request(app).post("/api/attributes").set(as("seller")).send({ name: "Mine", inputType: "TEXT" })).status).toBe(403);
      const ram = await Attribute.findOne({ slug: "ram" });
      expect((await request(app).patch(`/api/attributes/${ram._id}`).set(as("admin")).send({ inputType: "TEXT" })).status).toBe(409);
      expect((await request(app).delete(`/api/attributes/${ram._id}`).set(as("admin"))).status).toBe(409);
      // Admins extend a dropdown without code.
      expect((await request(app).patch(`/api/attributes/${ram._id}`).set(as("admin")).send({ options: [...ram.options, "24 GB"] })).status).toBe(200);
      expect((await request(app).get(`/api/categories/${(await cat("Electronics & Technology", "Mobile Phones & Accessories"))._id}/template`)).body.fields.find((f) => f.slug === "ram").options).toContain("24 GB");
      expect((await request(app).delete(`/api/attributes/${mount.body.attribute.id}`).set(as("admin"))).status).toBe(200);
    });

    test("a child adds, overrides and switches off inherited fields; each change is a new version", async () => {
      const laptops = await cat("Electronics & Technology", "Laptops & Computers");
      const gaming = (await request(app).post("/api/categories").set(as("admin")).send({ name: "Gaming Laptops", parentId: String(laptops._id) })).body.category;
      const set = await request(app).put(`/api/categories/${gaming.id}/template`).set(as("admin")).send({
        fields: [
          { slug: "gpu", required: true }, // inherited as optional: required here
          { slug: "ram", overrides: { options: ["16 GB", "32 GB", "64 GB"], label: "Memory" } },
          { slug: "color", disabled: true },
          { slug: "battery-life" },
        ],
        note: "Gaming laptops",
      });
      expect(set.status).toBe(200);
      const fields = set.body.template.fields;
      const by = (slug) => fields.find((f) => f.slug === slug);
      expect(by("brand").inheritedFrom.name).toBe("Electronics & Technology");
      expect([by("gpu").required, by("gpu").inheritedFrom.name]).toEqual([true, "Gaming Laptops"]);
      expect([by("ram").name, by("ram").options]).toEqual(["Memory", ["16 GB", "32 GB", "64 GB"]]);
      expect(by("color")).toBeUndefined();
      expect(by("battery-life")).toBeTruthy();
      // Fields keep their place when a child overrides them.
      expect(fields.findIndex((f) => f.slug === "ram")).toBeLessThan(fields.findIndex((f) => f.slug === "gpu"));
      expect(set.body.template.version).toBe(2);
      expect((await CategoryTemplateVersion.find({ category: gaming.id })).length).toBe(1);
      // The parent is untouched.
      expect((await request(app).get(`/api/categories/${laptops._id}/template`)).body.fields.find((f) => f.slug === "gpu").required).toBe(false);
      expect((await request(app).put(`/api/categories/${gaming.id}/template`).set(as("admin")).send({ fields: [{ slug: "nope" }] })).status).toBe(400);
      expect((await request(app).put(`/api/categories/${gaming.id}/template`).set(as("seller")).send({ fields: [] })).status).toBe(403);
    });
  });

  describe("products and their specifications", () => {
    test("each product type gets its own form, checked on the server", async () => {
      const phone = await cat("Electronics & Technology", "Mobile Phones & Accessories");
      const ok = await newProduct(phone, { name: "Galaxy A15", specs: phoneSpecs });
      expect(ok.status).toBe(201);
      const saved = await Product.findById(ok.body.product._id);
      expect(saved.specs).toEqual({ brand: "Samsung", model: "Galaxy A15", condition: "New", ram: "4 GB", storage: "128 GB", "battery-capacity": { value: 5000, unit: "mAh" }, "screen-size": { value: 6.5, unit: "in" }, network: ["4G", "5G"], color: "Black" });
      expect([saved.specsReview, saved.templateVersion]).toEqual([false, 1]);
      const index = await ProductSpec.find({ product: saved._id }).lean();
      expect(index.filter((r) => r.attributeSlug === "network").map((r) => r.valueText).sort()).toEqual(["4G", "5G"]);
      expect(index.find((r) => r.attributeSlug === "screen-size").valueNumber).toBe(6.5);

      const missing = await newProduct(phone, { specs: { model: "X" } });
      expect(missing.status).toBe(400);
      expect(missing.body.errors.map((e) => e.field)).toEqual(["brand", "condition"]);
      expect((await newProduct(phone, { specs: { ...phoneSpecs, ram: "5 GB" } })).body.message).toMatch(/RAM: choose one of/);
      expect((await newProduct(phone, { specs: { ...phoneSpecs, "shoe-size": ["42"] } })).body.message).toMatch(/"shoe-size" is not a specification of this category/);
      expect((await newProduct(phone, { specs: { ...phoneSpecs, "screen-size": "6 cm" } })).status).toBe(400);

      const laptop = await newProduct(await cat("Electronics & Technology", "Laptops & Computers"), { specs: { brand: "HP", condition: "Refurbished", processor: "Intel Core i5", ram: "8 GB", storage: "512 GB", "screen-size": "15.6 in" } });
      expect(laptop.status).toBe(201);
      const shirt = await newProduct(await cat("Fashion & Clothing", "Men's Clothing"), { specs: { gender: "Men", condition: "New", "clothing-size": "S, M, L", material: "Cotton" } });
      expect(shirt.status).toBe(201);
      expect((await Product.findById(shirt.body.product._id)).specs["clothing-size"]).toEqual(["S", "M", "L"]);
      const shoes = await newProduct(await cat("Shoes & Footwear", "Sneakers"), { specs: { gender: "Unisex", condition: "New", "shoe-size": ["40", "41", "42"] } });
      expect(shoes.status).toBe(201);
      expect((await newProduct(await cat("Shoes & Footwear", "Sneakers"), { specs: { gender: "Unisex", condition: "New", ram: "8 GB" } })).status).toBe(400);
    });

    test("older apps that send no specifications still work; the product is flagged and old fields carried over", async () => {
      const phone = await cat("Electronics & Technology", "Mobile Phones & Accessories");
      const res = await newProduct(phone, { brand: "Tecno", color: "Blue", model: "Spark 20" });
      expect(res.status).toBe(201);
      const p = await Product.findById(res.body.product._id);
      expect(p.specs).toEqual({ brand: "Tecno", model: "Spark 20", color: "Blue" });
      expect(p.specsReview).toBe(true); // condition is required and missing
      // Editing other fields leaves the specifications alone; sending them fixes the flag.
      expect((await request(app).put(`/api/products/${p._id}`).set(as("seller")).send({ price: 90000 })).status).toBe(200);
      expect((await Product.findById(p._id)).specsReview).toBe(true);
      const fixed = await request(app).put(`/api/products/${p._id}`).set(as("seller")).send({ specs: { ...p.specs, condition: "New" } });
      expect(fixed.status).toBe(200);
      expect((await Product.findById(p._id)).specsReview).toBe(false);
    });

    test("changing category keeps the values that still fit", async () => {
      const phone = await cat("Electronics & Technology", "Mobile Phones & Accessories");
      const p = (await newProduct(phone, { specs: phoneSpecs })).body.product;
      const tablets = await cat("Electronics & Technology", "Tablets & E-readers");
      const moved = await request(app).put(`/api/products/${p._id}`).set(as("seller")).send({ category: String(tablets._id) });
      expect(moved.status).toBe(200);
      const after = await Product.findById(p._id);
      expect(after.specs).toEqual({ brand: "Samsung", model: "Galaxy A15", condition: "New" });
      expect(after.specsReview).toBe(false);
    });

    test("a template change flags products that no longer fit without touching their values", async () => {
      const phone = await cat("Electronics & Technology", "Mobile Phones & Accessories");
      const p = (await newProduct(phone, { specs: phoneSpecs })).body.product;
      const own = (await request(app).get(`/api/categories/${phone._id}/template/fields`).set(as("admin"))).body.fields;
      const fields = own.map((f) => ({ slug: f.slug, required: f.slug === "camera" ? true : f.required }));
      const res = await request(app).put(`/api/categories/${phone._id}/template`).set(as("admin")).send({ fields });
      expect([res.status, res.body.flagged]).toEqual([200, 1]);
      const after = await Product.findById(p._id);
      expect([after.specsReview, after.templateVersion, after.specs.ram]).toEqual([true, 2, "4 GB"]);
      expect((await request(app).get(`/api/categories/${phone._id}/template/versions`).set(as("admin"))).body.versions[0].version).toBe(2);
    });
  });

  describe("variations", () => {
    test("variants use the category's variation attributes; SKUs are unique; checkout takes the exact variant and never oversells", async () => {
      const men = await cat("Fashion & Clothing", "Men's Clothing");
      const p = (await newProduct(men, { name: "T-shirt", price: 15000, specs: { gender: "Men", condition: "New", material: "Cotton" } })).body.product;
      const put = (variants) => request(app).put(`/api/products/${p._id}/variants`).set(as("seller")).send({ variants });
      expect((await put([{ options: { Fabric: "Silk" }, stockQuantity: 1 }])).body.message).toMatch(/"Fabric" can't vary for this category/);
      expect((await put([{ options: { Size: "XXXXL" }, stockQuantity: 1 }])).status).toBe(400);
      expect((await put([{ options: { Colour: "black", Size: "m" }, stockQuantity: 1, sku: "TS-1" }, { options: { Colour: "Black", Size: "M" }, stockQuantity: 1, sku: "TS-2" }])).status).toBe(400); // the same combination twice
      expect((await put([{ options: { Color: "Black", Size: "M" }, sku: "A" }, { options: { Color: "White", Size: "M" }, sku: "A" }])).status).toBe(400);
      const set = await put([
        { options: { Color: "black", Size: "m" }, stockQuantity: 2, sku: "TS-BLK-M" },
        { options: { Color: "Black", Size: "L" }, stockQuantity: 1, sku: "TS-BLK-L" },
        { options: { Color: "White", Size: "M" }, stockQuantity: 8, price: 16000, sku: "TS-WHT-M" },
      ]);
      expect(set.status).toBe(200);
      expect(set.body.variants.map((v) => v.label)).toEqual(["Black / M", "Black / L", "White / M"]);
      // Another product of the same seller can't reuse a SKU.
      const other = (await newProduct(men, { name: "Polo", specs: { gender: "Men", condition: "New" } })).body.product;
      expect((await request(app).put(`/api/products/${other._id}/variants`).set(as("seller")).send({ variants: [{ options: { Size: "S" }, sku: "TS-BLK-M" }] })).status).toBe(409);

      const blackL = set.body.variants[1];
      const buy = (quantity) => request(app).post("/api/orders/direct-checkout").set(as("buyer")).send({
        shippingAddress: { street: "KG 11 Ave 18", district: "Gasabo", sector: "Remera", province: "Kigali City" },
        recipient: { name: "Aline Uwase", phone: "0788123456" }, deliveryMethod: "standard",
        items: [{ productId: blackL.key, quantity }],
      });
      expect((await buy(2)).status).toBe(400); // only one black L
      expect((await buy(1)).status).toBe(201);
      const after = await ProductVariant.find({ product: p._id }).sort({ position: 1 }).lean();
      expect(after.map((v) => v.stockQuantity)).toEqual([2, 0, 8]);
      expect((await Product.findById(p._id)).stockQuantity).toBe(10);
      expect((await buy(1)).status).toBe(400);
    });
  });

  describe("category requests", () => {
    test("sellers ask, never create; duplicates are refused; Ikiguzi approves, rejects or merges and tells them", async () => {
      const phones = await cat("Electronics & Technology", "Mobile Phones & Accessories");
      // The old "add a category" button now sends a request.
      const asked = await request(app).post("/api/categories").set(as("seller")).send({ name: "Phone Cases", parentId: String(phones._id), reason: "I sell many cases." });
      expect([asked.status, asked.body.requested, asked.body.request.status]).toEqual([202, true, "PENDING"]);
      expect(await Category.exists({ name: "Phone Cases" })).toBeFalsy();
      expect((await request(app).post("/api/category-requests").set(as("otherSeller")).send({ name: "phone cases", parentId: String(phones._id) })).body.message).toMatch(/Another seller already asked/);
      expect((await request(app).post("/api/category-requests").set(as("seller")).send({ name: "Sneakers", parentId: String((await cat("Shoes & Footwear"))._id) })).status).toBe(409);
      expect((await request(app).post("/api/category-requests").set(as("buyer")).send({ name: "Toys" })).status).toBe(403);
      expect((await request(app).post(`/api/category-requests/${asked.body.request.id}/review`).set(as("seller")).send({ action: "APPROVE" })).status).toBe(403);

      const list = (await request(app).get("/api/category-requests?status=PENDING").set(as("admin"))).body.requests;
      expect(list.map((r) => [r.name, r.parentName, r.requesterName])).toEqual([["Phone Cases", "Mobile Phones & Accessories", "Kigali Tech"]]);
      const approved = await request(app).post(`/api/category-requests/${asked.body.request.id}/review`).set(as("admin")).send({ action: "APPROVE", name: "Phone Cases & Covers" });
      expect([approved.status, approved.body.request.status, approved.body.category.name]).toEqual([200, "APPROVED", "Phone Cases & Covers"]);
      expect((await request(app).post(`/api/category-requests/${asked.body.request.id}/review`).set(as("admin")).send({ action: "REJECT", note: "Too late" })).status).toBe(409);
      // Every seller can use it now, and it inherits the phone form.
      const used = await request(app).post("/api/products").set(as("otherSeller")).send({ name: "Case", description: "A case.", price: 3000, stockQuantity: 5, mainImage: "/c.png", category: approved.body.category.id, specs: { brand: "Generic", condition: "New" } });
      expect(used.status).toBe(201);
      await new Promise((r) => setTimeout(r, 100));
      expect((await Notification.find({ recipient: seller._id }).lean()).map((n) => n.message)).toContain('"Phone Cases & Covers" is now a category. You can choose it for your products.');

      const second = (await request(app).post("/api/category-requests").set(as("seller")).send({ name: "Cellphones" })).body.request;
      expect((await request(app).post(`/api/category-requests/${second.id}/review`).set(as("admin")).send({ action: "REJECT" })).status).toBe(400);
      const merged = await request(app).post(`/api/category-requests/${second.id}/review`).set(as("admin")).send({ action: "MERGE", categoryId: String(phones._id) });
      expect([merged.body.request.status, merged.body.request.category]).toEqual(["MERGED", String(phones._id)]);
      const third = (await request(app).post("/api/category-requests").set(as("seller")).send({ name: "Fidget toys" })).body.request;
      const rejected = await request(app).post(`/api/category-requests/${third.id}/review`).set(as("admin")).send({ action: "REJECT", note: "Use Toys & Games." });
      expect(rejected.body.request.status).toBe("REJECTED");
      expect((await request(app).get("/api/category-requests/mine").set(as("seller"))).body.requests.map((r) => r.status)).toEqual(["REJECTED", "MERGED", "APPROVED"]);
    });
  });

  describe("buyers: browsing, filters, comparison", () => {
    test("the shop filters on the server by category subtree, specifications, variant values, price and text", async () => {
      const phone = await cat("Electronics & Technology", "Mobile Phones & Accessories");
      const laptop = await cat("Electronics & Technology", "Laptops & Computers");
      const mk = async (category, name, price, specs, extra = {}) => (await newProduct(category, { name, price, status: "ACTIVE", specs, ...extra })).body.product;
      const a15 = await mk(phone, "Galaxy A15", 180000, phoneSpecs);
      const pixel = await mk(phone, "Pixel 8", 650000, { ...phoneSpecs, brand: "Google", model: "Pixel 8", ram: "8 GB", "screen-size": { value: 6.2, unit: "in" }, network: ["5G"] });
      const hp = await mk(laptop, "HP ProBook", 700000, { brand: "HP", condition: "New", processor: "Intel Core i5", ram: "8 GB", storage: "512 GB", "screen-size": "15.6 in" });
      // Sold in 8 GB and 16 GB: found by either RAM filter.
      expect((await request(app).put(`/api/products/${hp._id}/variants`).set(as("seller")).send({ variants: [{ options: { RAM: "8 GB" }, stockQuantity: 2 }, { options: { RAM: "16 GB" }, stockQuantity: 1, price: 800000 }] })).status).toBe(200);
      await mk(phone, "Hidden draft", 1000, phoneSpecs, { status: "DRAFT" });

      const browse = async (qs) => (await request(app).get(`/api/products/browse?${qs}`)).body;
      const names = (b) => b.products.map((p) => p.name);
      const electronics = await browse(`category=${(await cat("Electronics & Technology")).slug}&sort=price-low`);
      expect(names(electronics)).toEqual(["Galaxy A15", "Pixel 8", "HP ProBook"]);
      expect(electronics.category.children.find((c) => c.name === "Mobile Phones & Accessories").count).toBe(2);
      expect(electronics.priceRange).toEqual({ min: 180000, max: 700000 });
      expect(names(await browse(`category=${phone._id}&f[ram]=8 GB`))).toEqual(["Pixel 8"]);
      expect(names(await browse(`category=${phone._id}&f[ram]=4 GB,8 GB&sort=price-low`))).toEqual(["Galaxy A15", "Pixel 8"]);
      expect(names(await browse("f[ram]=16 GB"))).toEqual(["HP ProBook"]);
      expect(names(await browse(`category=${phone._id}&f[screen-size]=6.3..7`))).toEqual(["Galaxy A15"]);
      expect(names(await browse(`category=${phone._id}&f[network]=5G&f[brand]=Google`))).toEqual(["Pixel 8"]);
      expect(names(await browse("q=intel"))).toEqual(["HP ProBook"]); // a searchable specification
      expect(names(await browse("max=200000"))).toEqual(["Galaxy A15"]);
      const paged = await browse("limit=2&page=2&sort=price-high");
      expect([paged.total, paged.pages, names(paged)]).toEqual([3, 2, ["Galaxy A15"]]);
      expect((await browse("category=no-such-category")).notFound).toBe(true);

      const facets = (await request(app).get(`/api/categories/${phone.slug}/filters`)).body.filters;
      expect(facets.find((f) => f.slug === "ram").values).toEqual([{ value: "4 GB", count: 1 }, { value: "8 GB", count: 1 }]);
      expect(facets.find((f) => f.slug === "screen-size")).toEqual({ slug: "screen-size", name: "Screen Size", kind: "range", unit: "in", min: 6.2, max: 6.5 });
      expect(facets.some((f) => f.slug === "camera")).toBe(false); // not a filter

      // The product page carries its specifications and breadcrumb.
      const page = (await request(app).get(`/api/products/${pixel._id}`)).body.product;
      expect(page.categoryPath.map((c) => c.name)).toEqual(["Electronics & Technology", "Mobile Phones & Accessories"]);
      expect(page.specifications.find((x) => x.slug === "screen-size").display).toBe("6.2 in");

      // Comparison shows only comparable fields that one of them has.
      const cmp = (await request(app).get(`/api/products/compare?ids=${a15._id},${pixel._id}`)).body;
      expect(cmp.fields.map((f) => f.slug)).toEqual(["brand", "model", "condition", "ram", "storage", "battery-capacity", "screen-size", "operating-system", "network", "color"].filter((x) => x !== "operating-system"));
      expect(cmp.products.map((p) => p.compare.ram)).toEqual(["4 GB", "8 GB"]);
      expect((await request(app).get(`/api/products/compare?ids=${a15._id}`)).status).toBe(400);
    });
  });

  describe("seller collections", () => {
    test("a seller groups their own products; buyers see visible collections with live products", async () => {
      const phone = await cat("Electronics & Technology", "Mobile Phones & Accessories");
      const a = (await newProduct(phone, { specs: phoneSpecs })).body.product;
      const b = (await newProduct(phone, { specs: phoneSpecs, status: "DRAFT" })).body.product;
      const theirs = await Product.create({ vendor: otherSeller._id, category: phone._id, name: "Theirs", description: "x", price: 1, stockQuantity: 1, status: "ACTIVE", media: { mainImage: "/t.png", gallery: [] } });
      expect((await request(app).post("/api/collections").set(as("seller")).send({ name: "Best Sellers", products: [a._id, String(theirs._id)] })).status).toBe(400);
      const made = await request(app).post("/api/collections").set(as("seller")).send({ name: "Best Sellers", products: [a._id, b._id] });
      expect(made.status).toBe(201);
      expect((await request(app).post("/api/collections").set(as("seller")).send({ name: "best sellers" })).status).toBe(409);
      await request(app).post("/api/collections").set(as("seller")).send({ name: "Hidden", visible: false });
      const store = (await request(app).get(`/api/collections/store/${seller._id}`)).body.collections;
      expect(store.map((c) => [c.name, c.products])).toEqual([["Best Sellers", [a._id]]]);
      expect((await request(app).patch(`/api/collections/${made.body.collection.id}`).set(as("otherSeller")).send({ name: "Mine" })).status).toBe(404);
      // A collection is not a marketplace category.
      expect(await Category.exists({ name: "Best Sellers" })).toBeFalsy();
    });
  });
});
