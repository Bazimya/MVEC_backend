require("../helpers/jest-shim"); // Jest-style API on node:test
const db = require("../helpers/mysql"); // MySQL test database (first, before models)
const request = require("supertest");
const jwt = require("jsonwebtoken");
const express = require("express");
const User = require("../../src/models/User");
const Vendor = require("../../src/models/Vendor");
const Rider = require("../../src/models/Rider");
const Order = require("../../src/models/Order");
const Delivery = require("../../src/models/Delivery");

// The message directory and profile cards: businesses are public, people are not.
describe("Message directory and profile cards", () => {
  let app;
  let users;
  const secret = "contacts_secret";
  const as = (who) => ({ Authorization: `Bearer ${jwt.sign({ userId: users[who]._id }, secret)}` });
  const find = async (who, query) => (await request(app).get("/api/conversations/contacts").query(query).set(as(who))).body.contacts;
  const names = async (who, query = { browse: "1" }) => (await find(who, query)).map((c) => c.displayName).sort();
  const card = (who, target) => request(app).get(`/api/conversations/contacts/${users[target]._id}`).set(as(who));

  beforeAll(async () => {
    process.env.JWT_SECRET = secret;
    await db.setup();
    app = express();
    app.use(express.json());
    app.use("/api/conversations", require("../../src/routes/conversation.routes"));
  });
  afterAll(async () => { await db.close(); });

  beforeEach(async () => {
    await db.reset();
    const make = (Fullname, role, n) => User.create({ Fullname, companyName: ["vendor", "supplier"].includes(role) ? Fullname : undefined, email: `c${n}@example.com`, password: "password123", phone: `07880007${String(n).padStart(2, "0")}`, role, isOnboarded: true });
    users = {
      shop: await make("Kigali Shop", "vendor", 1),
      other: await make("Other Shop", "vendor", 2),
      customer: await make("Aline Customer", "buyer", 3),
      stranger: await make("Bosco Stranger", "buyer", 4),
      rider: await make("Eric Rider", "delivery", 5),
      admin: await make("Nadia Admin", "super_admin", 6),
    };
    await Vendor.create({ user: users.shop._id, businessName: "Kigali Shop Ltd", email: "shop@example.com", phone: "0788000799", description: "Gadgets.", category: "Electronics", status: "ACTIVE", verificationStatus: "VERIFIED" });
    await Rider.create({ user: users.rider._id, vehicleType: "MOTORCYCLE", plateNumber: "RAB123A", district: "Gasabo", districts: ["Gasabo"], status: "APPROVED" });
    const order = await Order.create({ user: users.customer._id, orderNumber: "ORD-CONTACTS-1", items: [{ product: users.shop._id, vendor: users.shop._id, name: "Thing", price: 1000, quantity: 1 }], totalAmount: 1000, shippingAddress: { street: "KG 1", city: "Kigali", country: "Rwanda", district: "Gasabo", province: "Kigali City" } });
    await Delivery.create({ order: order._id, vendor: users.shop._id, rider: users.rider._id, status: "ASSIGNED", pickupLat: -1.95, pickupLng: 30.09, pickupName: "Kigali Shop", dropLat: -1.96, dropLng: 30.11 });
  });

  it("a short search with no browse flag still returns nothing (older apps)", async () => {
    expect((await find("stranger", { q: "a" })).length).toBe(0);
    expect((await find("stranger", {})).length).toBe(0);
  });

  it("a buyer with no dealings finds businesses and Ikiguzi, never other people", async () => {
    expect(await names("stranger")).toEqual(["Ikiguzi Support", "Kigali Shop Ltd", "Other Shop"]);
    expect((await find("stranger", { q: "Aline" })).length).toBe(0);
  });

  it("a seller also finds its own customers and delivery people, not other buyers", async () => {
    const found = await names("shop");
    expect(found).toContain("Aline Customer");
    expect(found).toContain("Eric Rider");
    expect(found.includes("Bosco Stranger")).toBe(false);
    expect((await names("other")).includes("Aline Customer")).toBe(false);
  });

  it("admins find everyone, and the type filter narrows the list", async () => {
    expect((await names("admin")).length).toBe(5);
    expect(await names("admin", { browse: "1", type: "buyer" })).toEqual(["Aline Customer", "Bosco Stranger"]);
  });

  it("a business card shows store details but keeps phone and email private", async () => {
    const res = await card("stranger", "shop");
    expect(res.status).toBe(200);
    expect(res.body.profile.business.name).toBe("Kigali Shop Ltd");
    expect(res.body.profile.business.description).toBe("Gadgets.");
    expect(res.body.profile.contact).toBe(undefined);
    expect(res.body.profile.contactPrivate).toBe(true);
    expect(JSON.stringify(res.body).includes("c1@example.com")).toBe(false);
  });

  it("a buyer's card is only for those who deal with them", async () => {
    expect((await card("stranger", "customer")).status).toBe(404);
    expect((await card("other", "customer")).status).toBe(404);
    const mine = await card("shop", "customer");
    expect(mine.body.profile.contact.email).toBe("c3@example.com");
    expect(mine.body.profile.ordersWithYou).toBe(1);
    expect((await card("admin", "customer")).body.profile.contact.phone).toBe("0788000703");
  });

  it("starting a conversation with a stranger shows their name but not their contacts", async () => {
    const made = await request(app).post("/api/conversations").set(as("other")).send({ recipientId: users.customer._id });
    expect(made.status).toBe(200);
    const res = await card("other", "customer");
    expect(res.status).toBe(200);
    expect(res.body.profile.name).toBe("Aline Customer");
    expect(res.body.profile.contact).toBe(undefined);
  });

  it("delivery details are for the people on the parcel", async () => {
    const seller = await card("shop", "rider");
    expect(seller.body.profile.delivery.plateNumber).toBe("RAB123A");
    const buyer = await card("customer", "rider");
    expect(buyer.body.profile.delivery.vehicleType).toBe("MOTORCYCLE");
    expect((await card("stranger", "rider")).status).toBe(404);
  });

  it("Ikiguzi support shows no personal details to others", async () => {
    const res = await card("stranger", "admin");
    expect(res.body.profile.name).toBe("Ikiguzi Support");
    expect(res.body.profile.personName).toBe("");
    expect(res.body.profile.contact).toBe(undefined);
  });

  it("reading a conversation adds the reader and never marks the sender's own messages unread", async () => {
    const id = (await request(app).post("/api/conversations").set(as("customer")).send({ recipientId: users.shop._id })).body.conversation._id;
    for (const content of ["One", "Two"]) await request(app).post(`/api/conversations/${id}/messages`).set(as("customer")).send({ content });
    const unread = async (who) => (await request(app).get("/api/conversations").set(as(who))).body.conversations[0].unreadCount;
    expect(await unread("shop")).toBe(2);
    expect(await unread("customer")).toBe(0);

    expect((await request(app).patch(`/api/conversations/${id}/read`).set(as("shop"))).body.updated).toBe(2);
    const messages = (await request(app).get(`/api/conversations/${id}/messages`).set(as("customer"))).body.messages;
    for (const m of messages) expect(m.readBy.map(String).sort()).toEqual([String(users.customer._id), String(users.shop._id)].sort());
    expect(await unread("shop")).toBe(0);
    expect(await unread("customer")).toBe(0);
    expect((await request(app).patch(`/api/conversations/${id}/read`).set(as("shop"))).body.updated).toBe(0);
  });
});
