require("../helpers/jest-shim"); // Jest-style API on node:test
const db = require("../helpers/mysql"); // MySQL test database (first, before models)
const request = require("supertest");
const jwt = require("jsonwebtoken");
const express = require("express");
const User = require("../../src/models/User");
const Product = require("../../src/models/Product");
const Category = require("../../src/models/Category");
const Order = require("../../src/models/Order");
const Review = require("../../src/models/Review");
const ratings = require("../../src/services/rating.service");

jest.setTimeout(90000);

// Product reviews: only a buyer whose order was delivered can review (once), the rating is a whole
// number of stars, and every average, count and distribution is worked out from the stored reviews.
describe("Product reviews and ratings", () => {
  let app;
  let seller, buyer, buyer2, buyer3, stranger, product, other;
  const tokens = {};
  const secret = "reviews_secret";
  const as = (who) => ({ Authorization: `Bearer ${tokens[who]}` });
  const post = (who, body) => request(app).post("/api/reviews").set(as(who)).send(body);
  const listFor = (id, who) => request(app).get(`/api/reviews/product/${id}`).set(who ? as(who) : {});

  const deliveredOrder = (user, item, status = "DELIVERED") => Order.create({
    user: user._id, orderNumber: `ORD-${Math.random().toString(36).slice(2, 10)}`,
    items: [{ product: item._id, vendor: seller._id, category: item.category, name: item.name, price: 5000, quantity: 1 }],
    shippingAddress: { street: "KN 1", city: "Kigali", state: "Kigali", country: "Rwanda" },
    totalAmount: 5000, paymentStatus: "PAID", orderStatus: status, deliveryOtp: "123456",
  });

  beforeAll(async () => {
    process.env.JWT_SECRET = secret;
    await db.setup();
    app = express();
    app.use(express.json());
    app.use("/api/reviews", require("../../src/routes/review.routes"));
    app.use("/api/products", require("../../src/routes/product.routes"));
  });
  afterAll(async () => { await db.close(); });

  beforeEach(async () => {
    await db.reset();
    const make = (name, role, n) => User.create({ Fullname: name, companyName: name, email: `${role}${n}@example.com`, password: "password123", phone: `07880007${String(n).padStart(2, "0")}`, gender: "male", role, isOnboarded: true });
    seller = await make("Kigali Shop", "vendor", 1);
    buyer = await make("Aline Uwase", "buyer", 2);
    buyer2 = await make("Eric Mugisha", "buyer", 3);
    buyer3 = await make("Chantal Ingabire", "buyer", 4);
    stranger = await make("Not Bought", "buyer", 5);
    const category = await Category.create({ name: "Home", slug: "home" });
    const mk = (name) => Product.create({ vendor: seller._id, category: category._id, name, description: `${name}.`, price: 5000, stockQuantity: 9, status: "ACTIVE", media: { mainImage: "/x.png", gallery: [] } });
    product = await mk("Lamp");
    other = await mk("Chair");
    for (const [k, u] of Object.entries({ seller, buyer, buyer2, buyer3, stranger })) tokens[k] = jwt.sign({ userId: u._id }, secret);
  });

  describe("submitting a review", () => {
    test("a buyer with a delivered order reviews the product; it is saved for them under their own name", async () => {
      await deliveredOrder(buyer, product);
      const res = await post("buyer", { product: String(product._id), rating: 5, reviewText: "Bright light, great value.", user: String(buyer2._id) });
      expect(res.status).toBe(201);
      expect([res.body.review.rating, res.body.review.review, res.body.review.reviewer]).toEqual([5, "Bright light, great value.", "Aline Uwase"]);
      const [row] = await Review.find({});
      expect([String(row.user), String(row.product), row.status, row.isVerifiedPurchase]).toEqual([String(buyer._id), String(product._id), "PUBLISHED", true]); // a user id in the body is ignored
    });

    test("a signed-out visitor, someone who never bought it, and an order still on its way are all refused", async () => {
      expect((await request(app).post("/api/reviews").send({ product: String(product._id), rating: 5 })).status).toBe(401);
      expect((await post("stranger", { product: String(product._id), rating: 5, reviewText: "Never bought it" })).status).toBe(403);
      await deliveredOrder(buyer, product, "PROCESSING");
      expect((await post("buyer", { product: String(product._id), rating: 5, reviewText: "Not here yet" })).status).toBe(403);
      await deliveredOrder(buyer, other); // delivered, but a different product
      expect((await post("buyer", { product: String(product._id), rating: 5, reviewText: "Wrong product" })).status).toBe(403);
      expect(await Review.countDocuments({})).toBe(0);
    });

    test("the rating must be a whole number from 1 to 5", async () => {
      await deliveredOrder(buyer, product);
      for (const rating of [undefined, null, "", 0, 6, -1, 4.5, "abc", "5 stars", [5]]) {
        const res = await post("buyer", { product: String(product._id), rating, reviewText: "A fair description." });
        expect([rating, res.status]).toEqual([rating, 400]);
      }
      expect(await Review.countDocuments({})).toBe(0);
      expect((await post("buyer", { product: String(product._id), rating: "4", reviewText: "A fair description." })).status).toBe(201); // "4" from a form is fine
    });

    test("the written review is optional, but when given it is bounded and cleaned", async () => {
      await deliveredOrder(buyer, product);
      for (const reviewText of ["ok", "x".repeat(1001), 12345, { a: 1 }]) {
        expect((await post("buyer", { product: String(product._id), rating: 4, reviewText })).status).toBe(400);
      }
      expect(await Review.countDocuments({})).toBe(0);
      const ok = await post("buyer", { product: String(product._id), rating: 4, reviewText: "  Works   well\u0000  " });
      expect([ok.status, ok.body.review.review]).toEqual([201, "Works well"]);
    });

    test("a rating on its own is accepted", async () => {
      await deliveredOrder(buyer, product);
      const res = await post("buyer", { product: String(product._id), rating: 3 });
      expect([res.status, res.body.review.review]).toEqual([201, ""]);
    });

    test("one review per product: a second one, even sent twice at once, is refused", async () => {
      await deliveredOrder(buyer, product);
      const [a, b] = await Promise.all([1, 2].map(() => post("buyer", { product: String(product._id), rating: 5, reviewText: "Great lamp, thanks." })));
      expect([a.status, b.status].sort()).toEqual([201, 409]);
      expect((await post("buyer", { product: String(product._id), rating: 1, reviewText: "Changed my mind." })).status).toBe(409);
      expect(await Review.countDocuments({})).toBe(1);
    });

    test("unknown or malformed products", async () => {
      expect((await post("buyer", { product: "nope", rating: 5 })).status).toBe(400);
      expect((await post("buyer", { product: "6b0000000000000000000000", rating: 5 })).status).toBe(404);
      expect((await post("buyer", { rating: 5 })).status).toBe(400);
    });
  });

  describe("ratings come from the stored reviews", () => {
    const reviewAs = async (who, user, stars, text = "A decent product overall.") => {
      await deliveredOrder(user, product);
      const res = await post(who, { product: String(product._id), rating: stars, reviewText: text });
      expect(res.status).toBe(201);
      return res.body.review;
    };
    const productRow = async () => (await request(app).get(`/api/products/${product._id}`)).body.product;
    const inList = async () => (await request(app).get("/api/products")).body.products.find((p) => String(p._id) === String(product._id));

    test("average, count and distribution follow every review, and every product endpoint agrees", async () => {
      const empty = (await listFor(product._id)).body;
      expect([empty.count, empty.averageRating, empty.distribution, empty.reviews]).toEqual([0, 0, { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }, []]);
      expect([(await productRow()).averageRating, (await productRow()).reviewCount]).toEqual([0, 0]); // nobody has rated it: never a made-up number

      await reviewAs("buyer", buyer, 5);
      await reviewAs("buyer2", buyer2, 4);
      await reviewAs("buyer3", buyer3, 4);

      const list = (await listFor(product._id)).body;
      expect([list.count, list.averageRating, list.distribution]).toEqual([3, "4.3", { 1: 0, 2: 0, 3: 0, 4: 2, 5: 1 }]);
      expect(list.reviews.map((r) => [r.reviewer, r.rating, r.review])).toEqual([["Chantal I.", 4, "A decent product overall."], ["Eric M.", 4, "A decent product overall."], ["Aline U.", 5, "A decent product overall."]]);
      expect(list.reviews.every((r) => r.date && r.email === undefined)).toBe(true); // dated, and no email address is ever public

      const card = await inList();
      const page = await productRow();
      expect([card.averageRating, card.reviewCount, page.averageRating, page.reviewCount]).toEqual([4.3, 3, 4.3, 3]); // cards and the product page agree
      const slug = (await request(app).get("/api/products/recommendations")).body.products.find((p) => String(p._id) === String(product._id));
      expect([slug.averageRating, slug.reviewCount]).toEqual([4.3, 3]);
      const untouched = (await request(app).get("/api/products")).body.products.find((p) => String(p._id) === String(other._id));
      expect([untouched.averageRating, untouched.reviewCount]).toEqual([0, 0]); // another product is unaffected
    });

    test("a new review changes the numbers at once; hidden reviews never count", async () => {
      await reviewAs("buyer", buyer, 2);
      expect([(await productRow()).averageRating, (await productRow()).reviewCount]).toEqual([2, 1]);
      await reviewAs("buyer2", buyer2, 5);
      expect([(await productRow()).averageRating, (await productRow()).reviewCount]).toEqual([3.5, 2]);
      await Review.updateOne({ user: buyer._id }, { $set: { status: "HIDDEN" } }); // moderation
      const list = (await listFor(product._id)).body;
      expect([list.count, list.averageRating, list.distribution[2], list.distribution[5]]).toEqual([1, "5.0", 0, 1]);
      expect([(await inList()).averageRating, (await inList()).reviewCount]).toEqual([5, 1]);
    });

    test("signed-in shoppers learn whether they have reviewed it or are allowed to", async () => {
      await deliveredOrder(buyer, product);
      await deliveredOrder(buyer2, product);
      const state = async (who) => (await listFor(product._id, who)).body.viewer;
      expect(await state(undefined)).toEqual({ signedIn: false, reviewed: false, canReview: false });
      expect(await state("buyer")).toEqual({ signedIn: true, reviewed: false, canReview: true });
      expect(await state("stranger")).toEqual({ signedIn: true, reviewed: false, canReview: false }); // never bought it
      expect((await post("buyer", { product: String(product._id), rating: 5, reviewText: "Lovely and bright." })).status).toBe(201);
      expect(await state("buyer")).toEqual({ signedIn: true, reviewed: true, canReview: false });
      expect(await state("buyer2")).toEqual({ signedIn: true, reviewed: false, canReview: true });
      const mine = (await listFor(product._id, "buyer")).body.reviews;
      expect(mine.map((r) => r.mine)).toEqual([true]);
      expect((await listFor(product._id, "buyer2")).body.reviews.map((r) => r.mine)).toEqual([false]);
      expect((await request(app).get(`/api/reviews/product/${product._id}`).set({ Authorization: "Bearer garbage" })).status).toBe(200); // a bad token is just a visitor
    });

    test("reviews are stored for good: they are still there, with the same numbers, from a fresh read", async () => {
      await reviewAs("buyer", buyer, 3, "Does the job but is a little dim.");
      const stored = await Review.find({ product: product._id });
      expect(stored.map((r) => [r.rating, r.reviewText, String(r.user)])).toEqual([[3, "Does the job but is a little dim.", String(buyer._id)]]);
      const mineList = (await request(app).get("/api/reviews/mine").set(as("buyer"))).body.data;
      expect(mineList.map((r) => [r.rating, r.review])).toEqual([[3, "Does the job but is a little dim."]]);
      expect((await request(app).get("/api/reviews/mine").set(as("buyer2"))).body.data).toEqual([]); // not visible to anyone else's account
    });

    test("the rating summary: whole stars only, one decimal, nothing for no reviews", () => {
      expect(ratings.summarize([])).toEqual({ average: 0, count: 0, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } });
      expect(ratings.summarize([5, 4, 4])).toEqual({ average: 4.3, count: 3, distribution: { 1: 0, 2: 0, 3: 0, 4: 2, 5: 1 } });
      expect(ratings.summarize([1, 2, 3, 4, 5, 5]).average).toBe(3.3);
      expect(ratings.summarize([0, 6, "x", null, 5]).count).toBe(1); // junk never counts
    });
  });
});
