require("../helpers/jest-shim"); // Jest-style API on node:test
const db = require("../helpers/mysql"); // MySQL test database (first, before models)
const request = require("supertest");
const jwt = require("jsonwebtoken");
const express = require("express");
const User = require("../../src/models/User");
const Store = require("../../src/models/Store");
const Product = require("../../src/models/Product");
const Order = require("../../src/models/Order");
const Rider = require("../../src/models/Rider");
const Delivery = require("../../src/models/Delivery");
const VendorWallet = require("../../src/models/VendorWallet");
const Category = require("../../src/models/Category");
const commission = require("../../src/services/commission.service");
const deliveryService = require("../../src/services/delivery.service");

jest.setTimeout(90000);

// Notifications are written in the background after a request has already answered, so a test
// must wait for them instead of reading at once (or after a fixed sleep): a slow machine loses that race.
async function eventually(read, done, ms = 5000) {
  const end = Date.now() + ms;
  let value = await read();
  while (!done(value) && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 25));
    value = await read();
  }
  return value;
}

// Kigali: the store in Kimihurura, the buyer in Remera (about 3 km).
const STORE = { lat: -1.9536, lng: 30.0936 };
const BUYER = { lat: -1.9578, lng: 30.1127 };
const NEAR_STORE = { lat: -1.955, lng: 30.095 };
const FAR_AWAY = { lat: -2.6, lng: 29.74 }; // Huye

describe("Ikiguzi riders deliver sellers' parcels", () => {
  let app;
  let vendor, buyer, riderA, riderB, product;
  const tokens = {};
  const secret = "rider_delivery_secret";
  const as = (who) => ({ Authorization: `Bearer ${tokens[who]}` });
  const order = {
    shippingAddress: { street: "KG 11 Ave 18", district: "Gasabo", sector: "Remera", province: "Kigali City", ...BUYER },
    recipient: { name: "Aline Uwase", phone: "0788123456" },
    deliveryMethod: "standard",
  };

  beforeAll(async () => {
    process.env.JWT_SECRET = secret;
    delete process.env.PAYPACK_CLIENT_ID; // sandbox payments
    await db.setup();
    app = express();
    app.use(express.json());
    app.use("/api/orders", require("../../src/routes/order.routes"));
    app.use("/api/payments", require("../../src/routes/payment.routes"));
    app.use("/api/rider", require("../../src/routes/rider.routes"));
    app.use("/api/stores", require("../../src/routes/store.routes"));
    app.use("/api/admin", require("../../src/routes/admin.ops.routes"));
  });

  afterAll(async () => {
    await db.close();
  });

  beforeEach(async () => {
    await db.reset();
    commission.clearCache();
    const make = (name, role, n) => User.create({ Fullname: name, companyName: name, email: `${role}${n}@example.com`, password: "password123", phone: `07880006${String(n).padStart(2, "0")}`, gender: "male", role, isOnboarded: true });
    vendor = await make("Kigali Gadgets", "vendor", 1);
    buyer = await make("Aline Buyer", "buyer", 2);
    riderA = await make("Rider Alpha", "delivery", 3);
    riderB = await make("Rider Beta", "delivery", 4);
    const admin = await make("Admin", "super_admin", 5);
    const store = await Store.create({ vendor: vendor._id, isPrimary: true, storeName: "Kigali Gadgets", slug: "kigali-gadgets", contactEmail: "shop@example.com", contactPhone: "0788000601", status: "ACTIVE", pickupLat: STORE.lat, pickupLng: STORE.lng, riderDelivery: true, businessAddress: "KG 7 Ave" });
    const category = await Category.create({ name: "Electronics", slug: "electronics" });
    product = await Product.create({ vendor: vendor._id, store: store._id, category: category._id, name: "Headphones", description: "Wireless headphones.", sku: "HP-1", price: 20000, stockQuantity: 5, status: "ACTIVE", media: { mainImage: "/h.png", gallery: [] } });
    await deliveryService.register(riderA, { vehicleType: "MOTORBIKE", plateNumber: "RAB123A", approved: true });
    await deliveryService.register(riderB, { vehicleType: "MOTORBIKE", plateNumber: "RAB456B" });
    for (const [k, u] of Object.entries({ vendor, buyer, riderA, riderB, admin })) tokens[k] = jwt.sign({ userId: u._id }, secret);
  });

  const paidOrder = async () => {
    const bought = await request(app).post("/api/orders/direct-checkout").set(as("buyer")).send({ ...order, items: [{ productId: String(product._id), quantity: 1 }] });
    expect(bought.status).toBe(201);
    const id = bought.body.order.id;
    const paid = await request(app).post("/api/payments/pay").set(as("buyer")).send({ orderId: id, phoneNumber: "0788123456" });
    expect(paid.body.status).toBe("SUCCESS");
    return id;
  };
  const step = (id, status, extra = {}) => request(app).patch("/api/orders/vendor/status").set(as("vendor")).send({ orderId: id, status, ...extra });
  // Accepting opens the parcel to delivery people at once; preparing starts after.
  const preparing = async (id, extra) => {
    expect((await step(id, "ACCEPTED", extra)).status).toBe(200);
    expect((await step(id, "PROCESSING")).status).toBe(200);
    return id;
  };
  const readyUp = async (id) => {
    for (const status of ["PREPARED", "PACKAGED", "READY_FOR_SHIPMENT"]) expect((await step(id, status)).status).toBe(200);
    return id;
  };
  // The seller enters the pickup code the delivery person shows: that alone is the collection.
  const collect = async (id, who = "riderA") => {
    const { delivery } = (await request(app).get("/api/rider/deliveries/active").set(as(who))).body;
    expect(delivery.pickupCode).toMatch(/^\d{6}$/);
    return request(app).post(`/api/orders/vendor/${id}/verify-pickup`).set(as("vendor")).send({ code: delivery.pickupCode });
  };
  // Riders see a parcel as soon as its seller accepts the order.
  const preparedOrder = async () => preparing(await paidOrder());
  const goOnline = async (who, at) => {
    expect((await request(app).patch("/api/rider/location").set(as(who)).send(at)).status).toBe(200);
    return request(app).patch("/api/rider/availability").set(as(who)).send({ isOnline: true });
  };

  test("a rider chooses one of Rwanda's districts to work in", async () => {
    expect((await request(app).patch("/api/rider/area").set(as("riderA")).send({ district: "Atlantis" })).status).toBe(400);
    const res = await request(app).patch("/api/rider/area").set(as("riderA")).send({ district: "musanze" });
    expect(res.status).toBe(200);
    expect([res.body.rider.district, res.body.rider.province]).toEqual(["Musanze", "Northern Province"]);
    expect((await request(app).get("/api/rider/me").set(as("riderA"))).body.rider.district).toBe("Musanze");
  });

  test("a rider delivers in several districts and is woken for any of them", async () => {
    expect((await request(app).patch("/api/rider/area").set(as("riderA")).send({ districts: ["Kicukiro", "Nowhere"] })).status).toBe(400);
    const res = await request(app).patch("/api/rider/area").set(as("riderA")).send({ districts: ["kicukiro", "Gasabo", "Kicukiro"] });
    expect(res.status).toBe(200);
    expect(res.body.rider.districts).toEqual(["Kicukiro", "Gasabo"]);
    await Store.updateMany({ vendor: vendor._id }, { "address.city": "Gasabo" });
    await preparedOrder();
    const [job] = await Delivery.find({}).lean();
    expect((job.alerted || []).map(String)).toEqual([String(riderA._id)]);
  });

  test("checkout prices a rider parcel by distance from the store pin to the buyer's pin", async () => {
    const id = await paidOrder();
    const saved = await Order.findById(id);
    const [parcel] = saved.shippingBreakdown;
    expect(parcel.method).toBe("RIDER");
    // ~2.2 km straight × 1.3 road factor ≈ 2.8 km → 500 + 200 × km
    expect(parcel.fee).toBeGreaterThan(800);
    expect(parcel.fee).toBeLessThan(1600);
    expect(Math.abs(saved.shippingAddress.lat - BUYER.lat) < 1e-6).toBe(true);
  });

  test("accepted → claimed early → ready → pickup code → collected → buyer code → delivered; seller and rider are paid", async () => {
    expect((await goOnline("riderA", NEAR_STORE)).status).toBe(200);
    const id = await paidOrder();
    const fee = (await Order.findById(id)).shippingBreakdown[0].fee;
    expect((await Order.findById(id)).orderStatus).toBe("CONFIRMED");

    // The seller steps are in order; it can't ship a rider parcel itself, and can't skip ahead.
    expect((await step(id, "SHIPPED")).status).toBe(400);
    expect((await step(id, "PROCESSING")).status).toBe(400);
    expect((await step(id, "READY_FOR_SHIPMENT")).status).toBe(400);
    expect((await step(id, "ACCEPTED", { minVehicle: "MOTORCYCLE" })).status).toBe(200);

    // Delivery people see it the moment it is accepted (still being prepared), with no product photo.
    const offers = await request(app).get("/api/rider/deliveries/available").set(as("riderA"));
    expect(offers.status).toBe(200);
    expect(offers.body.deliveries).toHaveLength(1);
    const offer = offers.body.deliveries[0];
    expect(offer.fee).toBe(fee);
    expect(offer.minVehicle).toBe("MOTORCYCLE");
    expect(offer.ready).toBe(false);
    expect(offer.customer).toBeNull();
    expect(offer.dropoff.lat).toBeNull();
    expect(JSON.stringify(offer)).not.toMatch(/h\.png|mainImage|image/i);

    const accepted = await request(app).post(`/api/rider/deliveries/${offer.id}/accept`).set(as("riderA"));
    expect(accepted.status).toBe(200);
    expect(accepted.body.delivery.customer.phone).toBe("+250788123456");
    expect(accepted.body.delivery.stage).toBe("CLAIMED");
    expect(accepted.body.delivery.pickupCode).toBeNull(); // none until the seller marks it ready
    expect(JSON.stringify(accepted.body)).not.toMatch(/h\.png|mainImage/i);
    // The buyer sees who is coming; the seller sees who is coming too.
    const buyerView = (await request(app).get(`/api/orders/${id}`).set(as("buyer"))).body.order;
    expect(buyerView.deliveries[0].rider).toEqual({ name: "Rider Alpha", vehicle: "Motorcycle" });
    expect(buyerView.deliveryOtp).toBeUndefined(); // the buyer's code appears only once the parcel is on its way
    const sellerView = (await request(app).get(`/api/orders/${id}`).set(as("vendor"))).body.order;
    expect(sellerView.deliveries[0].rider.name).toBe("Rider Alpha");
    expect(sellerView.deliveryOtp).toBeUndefined();

    // Preparing continues while the rider travels. The rider cannot collect on their own.
    await step(id, "PROCESSING");
    expect((await request(app).patch(`/api/rider/deliveries/${offer.id}/status`).set(as("riderA")).send({ status: "PICKED_UP" })).status).toBe(409);
    expect((await step(id, "PACKAGED")).status).toBe(400); // prepared first
    await readyUp(id);
    const ready = (await request(app).get("/api/rider/deliveries/active").set(as("riderA"))).body.delivery;
    expect([ready.stage, ready.ready]).toEqual(["READY_FOR_PICKUP", true]);
    expect(ready.pickupCode).toMatch(/^\d{6}$/);
    // The pickup code is never in the seller's, buyer's or admin's view.
    for (const who of ["vendor", "buyer", "admin"]) expect(JSON.stringify((await request(app).get(`/api/orders/${id}`).set(as(who))).body)).not.toContain(ready.pickupCode);

    // A wrong pickup code is refused; the right one collects the parcel automatically.
    const wrongPickup = await request(app).post(`/api/orders/vendor/${id}/verify-pickup`).set(as("vendor")).send({ code: ready.pickupCode === "123456" ? "654321" : "123456" });
    expect(wrongPickup.status).toBe(400);
    expect(wrongPickup.body.message).toMatch(/4 attempts left/);
    const picked = await collect(id);
    expect(picked.status).toBe(200);
    expect((await Order.findById(id)).orderStatus).toBe("SHIPPED");
    expect((await Delivery.findById(offer.id)).status).toBe("PICKED_UP");
    // The pickup code is spent: it cannot be used again.
    expect((await request(app).post(`/api/orders/vendor/${id}/verify-pickup`).set(as("vendor")).send({ code: ready.pickupCode })).status).toBe(409);

    // Now the buyer can see their delivery code (and nobody else can).
    expect((await request(app).get(`/api/orders/${id}`).set(as("buyer"))).body.order.deliveryOtp).toMatch(/^\d{6}$/);
    expect((await request(app).get(`/api/orders/${id}`).set(as("admin"))).body.order.deliveryOtp).toBeUndefined();
    expect((await request(app).get(`/api/orders/${id}`).set(as("vendor"))).body.order.deliveryOtp).toBeUndefined();

    // The rider can't deliver before heading out, and the order moves only with the codes.
    expect((await request(app).post(`/api/rider/deliveries/${offer.id}/confirm`).set(as("riderA")).send({ code: "000000" })).status).toBe(409);
    expect((await request(app).patch(`/api/rider/deliveries/${offer.id}/status`).set(as("riderA")).send({ status: "OUT_FOR_DELIVERY" })).status).toBe(200);
    expect((await Order.findById(id)).orderStatus).toBe("OUT_FOR_DELIVERY");

    const wrong = await request(app).post(`/api/rider/deliveries/${offer.id}/confirm`).set(as("riderA")).send({ code: "000000" });
    expect(wrong.status).toBe(400);
    expect(wrong.body.message).toMatch(/4 attempts left/);
    // The pickup code doesn't work as the delivery code (separate purposes).
    expect((await request(app).post(`/api/rider/deliveries/${offer.id}/confirm`).set(as("riderA")).send({ code: ready.pickupCode })).status).toBe(400);

    const { deliveryOtp } = await Order.findById(id);
    const done = await request(app).post(`/api/rider/deliveries/${offer.id}/confirm`).set(as("riderA")).send({ code: deliveryOtp });
    expect(done.status).toBe(200);
    expect([done.body.earned, done.body.settlement]).toEqual([fee, "SETTLED"]);
    // The delivery code is spent; confirming again changes nothing and pays nothing twice.
    expect((await request(app).post(`/api/rider/deliveries/${offer.id}/confirm`).set(as("riderA")).send({ code: deliveryOtp })).status).toBe(409);

    const after = await Order.findById(id);
    expect(after.orderStatus).toBe("DELIVERED");
    const riderWallet = await VendorWallet.findOne({ vendor: riderA._id });
    expect(riderWallet.availableBalance).toBe(fee);
    const sellerWallet = await VendorWallet.findOne({ vendor: vendor._id });
    expect(sellerWallet.pendingBalance).toBe(0);
    expect(sellerWallet.availableBalance).toBeGreaterThan(0);

    const wallet = await request(app).get("/api/rider/wallet").set(as("riderA"));
    expect(wallet.body.wallet.available).toBe(fee);
    const stats = await request(app).get("/api/rider/stats").set(as("riderA"));
    expect([stats.body.todayDeliveries, stats.body.todayEarnings]).toEqual([1, fee]);

    // One eight-stage timeline, all completed; the admin sees every actor and event.
    const finished = (await request(app).get(`/api/orders/${id}`).set(as("buyer"))).body.order;
    expect(finished.timeline).toHaveLength(8);
    expect(finished.timeline.map((t) => t.state)).toEqual(Array(8).fill("completed"));
    const history = (await request(app).get(`/api/orders/${id}`).set(as("admin"))).body.order.history;
    const names = history.map((h) => h.event);
    for (const event of ["ACCEPTED", "PREPARING", "PREPARED", "PACKAGED", "READY_FOR_PICKUP", "RIDER_ASSIGNED", "PICKUP_VERIFIED", "ON_THE_WAY", "DELIVERY_VERIFIED", "SETTLEMENT_COMPLETED"]) expect(names).toContain(event);
    const verified = history.find((h) => h.event === "PICKUP_VERIFIED");
    expect([verified.actorRole, verified.actorName]).toEqual(["vendor", "Kigali Gadgets"]);
  });

  test("settlement is idempotent and a failure keeps the delivery but is retried", async () => {
    const financial = require("../../src/services/financial.service");
    expect((await goOnline("riderA", NEAR_STORE)).status).toBe(200);
    const id = await paidOrder();
    await preparing(id);
    const [offer] = (await request(app).get("/api/rider/deliveries/available").set(as("riderA"))).body.deliveries;
    await request(app).post(`/api/rider/deliveries/${offer.id}/accept`).set(as("riderA"));
    await readyUp(id);
    expect((await collect(id)).status).toBe(200);
    await request(app).patch(`/api/rider/deliveries/${offer.id}/status`).set(as("riderA")).send({ status: "OUT_FOR_DELIVERY" });
    const { deliveryOtp } = await Order.findById(id);

    const original = financial.releaseEscrowToVendor;
    financial.releaseEscrowToVendor = async () => { throw new Error("payment provider down"); };
    let done;
    try {
      done = await request(app).post(`/api/rider/deliveries/${offer.id}/confirm`).set(as("riderA")).send({ code: deliveryOtp });
    } finally {
      financial.releaseEscrowToVendor = original;
    }
    // Delivered stays delivered; the money failure is recorded for retry.
    expect(done.status).toBe(200);
    expect(done.body.settlement).toBe("FAILED");
    expect((await Order.findById(id)).orderStatus).toBe("DELIVERED");
    const failed = await Delivery.findById(offer.id);
    expect([failed.status, failed.settlementStatus]).toEqual(["DELIVERED", "FAILED"]);
    expect(failed.settlementError).toMatch(/provider down/);
    expect((await VendorWallet.findOne({ vendor: riderA._id }))?.availableBalance || 0).toBe(0);

    // The retry pays once; running it again (or in parallel) pays nothing more.
    const [a, b] = await Promise.all([deliveryService.settleDelivery(offer.id), deliveryService.settleDelivery(offer.id)]);
    // Exactly one caller moved the money; the other found it already claimed (or already done).
    expect([a.ran, b.ran].filter(Boolean)).toHaveLength(1);
    expect((await deliveryService.settleDelivery(offer.id)).ran).toBe(false);
    const fee = (await Order.findById(id)).shippingBreakdown[0].fee;
    expect((await VendorWallet.findOne({ vendor: riderA._id })).availableBalance).toBe(fee);
    expect((await deliveryService.retrySettlements()).tried).toBe(0);
  });

  test("first rider to accept wins; a declined parcel is never offered to that rider again", async () => {
    await goOnline("riderA", NEAR_STORE);
    await Rider.updateOne({ user: riderB._id }, { $set: { status: "APPROVED" } });
    await goOnline("riderB", NEAR_STORE);
    const id = await paidOrder();
    await preparing(id);
    const [job] = await Delivery.find({ order: id });
    expect(job.offers.map((o) => String(o.rider)).sort()).toEqual([String(riderA._id), String(riderB._id)].sort());

    expect((await request(app).post(`/api/rider/deliveries/${job._id}/reject`).set(as("riderB"))).status).toBe(200);
    expect((await request(app).get("/api/rider/deliveries/available").set(as("riderB"))).body.deliveries).toHaveLength(0);
    expect((await request(app).post(`/api/rider/deliveries/${job._id}/accept`).set(as("riderA"))).status).toBe(200);
    expect((await request(app).post(`/api/rider/deliveries/${job._id}/accept`).set(as("riderB"))).status).toBe(409);
  });

  test("riders far away get no push offer but still see and can claim it; going offline before pickup hands the parcel back", async () => {
    await goOnline("riderA", FAR_AWAY);
    const id = await paidOrder();
    await preparing(id);
    const [job] = await Delivery.find({ order: id });
    expect(job.offers).toHaveLength(0);
    expect((await request(app).get("/api/rider/deliveries/available").set(as("riderA"))).body.deliveries).toHaveLength(1);
    expect((await request(app).post(`/api/rider/deliveries/${job._id}/accept`).set(as("riderA"))).status).toBe(200);
    const off = await request(app).patch("/api/rider/availability").set(as("riderA")).send({ isOnline: false });
    expect(off.body.handedBack).toBe(1);
    expect((await Delivery.findById(job._id)).status).toBe("READY_FOR_PICKUP");
  });

  test("a rider signs up with a verified phone and waits for approval", async () => {
    const phoneToken = (role) => jwt.sign({ phone: "+250788555777", purpose: "registration", role }, secret, { expiresIn: "15m" });
    const details = { fullName: "Rider Gamma", vehicleType: "MOTORBIKE", plateNumber: "RAC 777 C" };
    expect((await request(app).post("/api/rider/register").send({ ...details, verificationToken: phoneToken("buyer") })).status).toBe(400);

    const res = await request(app).post("/api/rider/register").send({ ...details, verificationToken: phoneToken("delivery") });
    expect(res.status).toBe(201);
    expect(res.body.token).toBeTruthy();
    expect(res.body.user.role).toBe("delivery");
    expect((await Rider.findOne({ user: res.body.user._id || res.body.user.id })).status).toBe("PENDING");
  });

  test("a rider waits for approval; an admin approves", async () => {
    const pending = await request(app).get("/api/rider/deliveries/available").set(as("riderB"));
    expect(pending.status).toBe(403);
    expect(pending.body.code).toBe("RIDER_PENDING");
    const list = await request(app).get("/api/admin/riders?status=PENDING").set(as("admin"));
    expect(list.body.riders.map((r) => r.name)).toEqual(["Rider Beta"]);
    expect((await request(app).patch(`/api/admin/riders/${list.body.riders[0].id}`).set(as("admin")).send({ status: "REJECTED" })).status).toBe(400);
    expect((await request(app).patch(`/api/admin/riders/${list.body.riders[0].id}`).set(as("admin")).send({ status: "APPROVED" })).status).toBe(200);
    expect((await request(app).get("/api/rider/deliveries/available").set(as("riderB"))).status).toBe(200);
  });

  test("cancelling the order withdraws its parcel from riders", async () => {
    await goOnline("riderA", NEAR_STORE);
    const id = await paidOrder();
    await preparing(id);
    expect((await request(app).patch("/api/orders/vendor/status").set(as("vendor")).send({ orderId: id, status: "CANCELLED" })).status).toBe(200);
    expect((await Delivery.findOne({ order: id })).status).toBe("CANCELLED");
    // The history records it (the seller had already accepted, so it is a cancellation, not a rejection).
    const OrderEvent = require("../../src/models/OrderEvent");
    expect((await OrderEvent.findOne({ order: String(id), event: "ORDER_CANCELLED" }))?.actorRole).toBe("vendor");
  });
  const acceptedParcel = async () => {
    await goOnline("riderA", NEAR_STORE);
    const id = await paidOrder();
    await preparing(id);
    const [offer] = (await request(app).get("/api/rider/deliveries/available").set(as("riderA"))).body.deliveries;
    expect((await request(app).post(`/api/rider/deliveries/${offer.id}/accept`).set(as("riderA"))).status).toBe(200);
    await readyUp(id);
    return { id, deliveryId: offer.id };
  };

  test("the buyer and the seller follow the rider live; others can't", async () => {
    const { id, deliveryId } = await acceptedParcel();
    await request(app).patch("/api/rider/location").set(as("riderA")).send({ ...NEAR_STORE, heading: 90, speedMps: 8, accuracyM: 12 });

    const live = await request(app).get(`/api/orders/${id}/live`).set(as("buyer"));
    expect(live.status).toBe(200);
    const [parcel] = live.body.parcels;
    expect([parcel.active, parcel.phase, parcel.target]).toEqual([true, "to_store", "store"]);
    expect(parcel.rider.name).toBe("Rider Alpha");
    expect(parcel.rider.plateNumber).toBe("RAB123A");
    expect(parcel.rider.location.heading).toBe(90);
    expect(parcel.route.distanceM).toBeGreaterThan(0);
    expect(new Date(parcel.route.etaAt).getTime()).toBeGreaterThan(Date.now());
    expect(parcel.route.steps).toBeUndefined();

    expect((await request(app).get(`/api/orders/${id}/live`).set(as("vendor"))).body.parcels).toHaveLength(1);
    expect((await request(app).get(`/api/orders/${id}/live`).set(as("riderB"))).status).toBe(403);

    // The rider's own view has turn-by-turn steps; after pickup it leads to the buyer.
    const nav = await request(app).get(`/api/rider/deliveries/${deliveryId}/navigation`).set(as("riderA"));
    expect(nav.body.route.steps.length).toBeGreaterThan(0);
    expect((await request(app).get(`/api/rider/deliveries/${deliveryId}/navigation`).set(as("riderB"))).status).toBe(404);
    expect((await collect(id)).status).toBe(200);
    const after = (await request(app).get(`/api/orders/${id}/live`).set(as("buyer"))).body.parcels[0];
    expect([after.phase, after.target]).toEqual(["to_buyer", "buyer"]);
  });

  test("a parcel not collected in time: reminder, then late, then another rider gets it", async () => {
    const { deliveryId } = await acceptedParcel();
    const assignedAt = new Date((await Delivery.findById(deliveryId)).assignedAt).getTime();
    const at = (minutes) => new Date(assignedAt + minutes * 60 * 1000);

    expect(await deliveryService.checkLatePickups(at(10))).toEqual({ warned: 0, flagged: 0, reassigned: 0 });
    expect(await deliveryService.checkLatePickups(at(26))).toEqual({ warned: 1, flagged: 0, reassigned: 0 });
    expect(await deliveryService.checkLatePickups(at(27))).toEqual({ warned: 0, flagged: 0, reassigned: 0 });
    expect(await deliveryService.checkLatePickups(at(31))).toEqual({ warned: 0, flagged: 1, reassigned: 0 });
    expect((await Delivery.findById(deliveryId)).lateAt).toBeTruthy();
    expect(await deliveryService.checkLatePickups(at(46))).toEqual({ warned: 0, flagged: 0, reassigned: 1 });

    const back = await Delivery.findById(deliveryId);
    expect([back.status, back.rider]).toEqual(["READY_FOR_PICKUP", null]);
    expect(back.rejectedBy.map(String)).toContain(String(riderA._id));
  });

  test("an admin sees parcels on the way and can hand one back before pickup", async () => {
    const { deliveryId } = await acceptedParcel();
    const list = await request(app).get("/api/admin/deliveries").set(as("admin"));
    expect(list.status).toBe(200);
    expect(list.body.deliveries.map((d) => d.deliveryId)).toEqual([deliveryId]);
    expect(list.body.deliveries[0].rider.location).toBeTruthy();

    expect((await request(app).post(`/api/admin/deliveries/${deliveryId}/release`).set(as("admin")).send({})).status).toBe(400); // a reason is required
    expect((await request(app).post(`/api/admin/deliveries/${deliveryId}/release`).set(as("admin")).send({ note: "Rider unreachable" })).status).toBe(200);
    expect((await Delivery.findById(deliveryId)).status).toBe("READY_FOR_PICKUP");
    // The intervention is in the immutable history, with who, why and the before/after status.
    const OrderEvent = require("../../src/models/OrderEvent");
    const event = await OrderEvent.findOne({ event: "ADMIN_INTERVENTION" }).lean();
    expect([event.actorRole, event.fromStatus, event.toStatus]).toEqual(["admin", "ASSIGNED", "READY_FOR_PICKUP"]);
    expect(event.reason).toMatch(/Rider unreachable/);
    expect((await request(app).post(`/api/admin/deliveries/${deliveryId}/release`).set(as("admin"))).status).toBe(409);
    expect((await request(app).post(`/api/admin/deliveries/${deliveryId}/release`).set(as("riderA"))).status).toBe(403);
  });

  test("a rider withdraws what they earned to mobile money", async () => {
    const { id, deliveryId } = await acceptedParcel();
    expect((await collect(id)).status).toBe(200);
    await request(app).patch(`/api/rider/deliveries/${deliveryId}/status`).set(as("riderA")).send({ status: "OUT_FOR_DELIVERY" });
    const { deliveryOtp } = await Order.findById(id);
    const earned = (await request(app).post(`/api/rider/deliveries/${deliveryId}/confirm`).set(as("riderA")).send({ code: deliveryOtp })).body.earned;
    expect(earned).toBeGreaterThanOrEqual(1000);

    const tooMuch = await request(app).post("/api/rider/wallet/withdrawals").set(as("riderA")).send({ amount: earned + 1, payoutDetails: { accountName: "Rider Alpha", accountNumber: "0788000603" } });
    expect(tooMuch.status).toBe(400);
    const paid = await request(app).post("/api/rider/wallet/withdrawals").set(as("riderA")).send({ amount: 1000, payoutDetails: { accountName: "Rider Alpha", accountNumber: "0788000603" } });
    expect(paid.status).toBeLessThan(300);
    const { wallet } = (await request(app).get("/api/rider/wallet").set(as("riderA"))).body;
    expect(wallet.available).toBe(earned - 1000);
    expect((await request(app).get("/api/rider/wallet/withdrawals").set(as("riderA"))).body.payouts).toHaveLength(1);
  });
  test("riders hear nothing when the buyer pays; they see the parcel once the seller accepts, follow its steps, and collect only once it is ready", async () => {
    const Notification = require("../../src/models/Notification");
    const titlesFor = async (user) => (await Notification.find({ recipient: user._id }).lean()).map((n) => n.title);
    expect((await goOnline("riderA", NEAR_STORE)).status).toBe(200);
    const id = await paidOrder();
    expect((await request(app).get("/api/rider/deliveries/available").set(as("riderA"))).body.deliveries).toHaveLength(0);
    expect(await Delivery.countDocuments({})).toBe(0);
    expect((await titlesFor(riderA)).some((t) => /New delivery|waiting near you/.test(t))).toBe(false);
    expect((await step(id, "ACCEPTED")).status).toBe(200);

    // Offered the moment the seller accepts, saying the seller hasn't finished.
    const offers = (await request(app).get("/api/rider/deliveries/available").set(as("riderA"))).body.deliveries;
    expect(offers).toHaveLength(1);
    expect([offers[0].ready, offers[0].waitingForSeller, offers[0].stage]).toEqual([false, true, "AVAILABLE"]);
    const heard = await eventually(() => titlesFor(riderA), (titles) => titles.some((t) => /New delivery/.test(t)));
    expect(heard.some((t) => /New delivery/.test(t))).toBe(true);
    const accepted = await request(app).post(`/api/rider/deliveries/${offers[0].id}/accept`).set(as("riderA"));
    expect(accepted.status).toBe(200);
    expect(accepted.body.message).toMatch(/still preparing/);
    expect(accepted.body.delivery.allowedNextStatuses).toEqual([]);
    // Always eight stages, in order: three done, the rest ahead.
    const stages = accepted.body.delivery.progress;
    expect(stages.map((p) => p.key)).toEqual(["PAID", "ACCEPTED", "PREPARING", "PACKAGED", "READY", "COLLECTED", "ON_THE_WAY", "DELIVERED"]);
    expect(stages.map((p) => p.state)).toEqual(["completed", "completed", "current", "upcoming", "upcoming", "upcoming", "upcoming", "upcoming"]);

    // No collection, no pickup code, and no late-pickup clock before the seller has it ready.
    const early = await request(app).post(`/api/orders/vendor/${id}/verify-pickup`).set(as("vendor")).send({ code: "123456" });
    expect(early.status).toBe(409);
    expect(early.body.message).toMatch(/ready for pickup first/);
    expect((await deliveryService.checkLatePickups(new Date(Date.now() + 3 * 3600 * 1000))).reassigned).toBe(0);

    // The seller's steps reach the rider; ready tells them to collect it, with no refresh needed (a push notification).
    expect((await step(id, "PROCESSING")).status).toBe(200);
    await readyUp(id);
    expect(await eventually(() => titlesFor(riderA), (titles) => titles.includes("Package ready for pickup"))).toContain("Package ready for pickup");
    const trip = (await request(app).get("/api/rider/deliveries/active").set(as("riderA"))).body.delivery;
    expect([trip.ready, trip.stage, trip.allowedNextStatuses]).toEqual([true, "READY_FOR_PICKUP", []]);
    expect(trip.progress.find((p) => p.key === "READY").state).toBe("completed");
    // The buyer's live view sees the rider heading to the store.
    const live = (await request(app).get(`/api/orders/${id}/live`).set(as("buyer"))).body.parcels[0];
    expect([live.active, live.ready, live.phase]).toEqual([true, true, "to_store"]);
    expect((await collect(id)).status).toBe(200);
  });

  test("a rider who claimed early can give the parcel back before pickup, with a reason, and another compatible rider can take it", async () => {
    expect((await goOnline("riderA", NEAR_STORE)).status).toBe(200);
    await Rider.updateOne({ user: riderB._id }, { $set: { status: "APPROVED" } });
    await preparedOrder();
    const [offer] = (await request(app).get("/api/rider/deliveries/available").set(as("riderA"))).body.deliveries;
    await request(app).post(`/api/rider/deliveries/${offer.id}/accept`).set(as("riderA"));
    expect((await request(app).post(`/api/rider/deliveries/${offer.id}/release`).set(as("riderA")).send({})).status).toBe(400); // a reason is required
    expect((await request(app).post(`/api/rider/deliveries/${offer.id}/release`).set(as("riderB")).send({ reason: "not mine to give" })).status).toBe(404); // someone else's
    expect((await request(app).post(`/api/rider/deliveries/${offer.id}/release`).set(as("riderA")).send({ reason: "My bike has a flat tyre" })).status).toBe(200);
    const back = await Delivery.findById(offer.id);
    expect([back.status, back.rider, back.releaseReason]).toEqual(["READY_FOR_PICKUP", null, "My bike has a flat tyre"]);
    // Never offered to that rider again, but a new compatible delivery person sees it at once.
    expect((await request(app).get("/api/rider/deliveries/available").set(as("riderA"))).body.deliveries).toHaveLength(0);
    expect((await request(app).get("/api/rider/deliveries/available").set(as("riderB"))).body.deliveries).toHaveLength(1);
    expect((await request(app).post(`/api/rider/deliveries/${offer.id}/release`).set(as("riderA")).send({ reason: "again please" })).status).toBe(404);
    expect((await request(app).post(`/api/rider/deliveries/${offer.id}/accept`).set(as("riderB"))).status).toBe(200);
    const OrderEvent = require("../../src/models/OrderEvent");
    const released = await OrderEvent.findOne({ event: "ASSIGNMENT_RELEASED" }).lean();
    expect([released.actorRole, released.reason]).toEqual(["delivery", "My bike has a flat tyre"]);
  });

  test("a rider can't release after the parcel was collected", async () => {
    const { id, deliveryId } = await acceptedParcel();
    expect((await collect(id)).status).toBe(200);
    const res = await request(app).post(`/api/rider/deliveries/${deliveryId}/release`).set(as("riderA")).send({ reason: "I changed my mind" });
    expect([res.status, res.body.code]).toEqual([409, "ALREADY_COLLECTED"]);
  });

  test("an offline rider last seen near the store is woken, opens the parcel from the notification and takes it", async () => {
    const Notification = require("../../src/models/Notification");
    expect((await goOnline("riderA", NEAR_STORE)).status).toBe(200);
    expect((await request(app).patch("/api/rider/availability").set(as("riderA")).send({ isOnline: false })).status).toBe(200);
    await preparedOrder();
    const [job] = await Delivery.find({}).lean();
    expect((job.alerted || []).map(String)).toEqual([String(riderA._id)]);
    const note = await eventually(() => Notification.findOne({ recipient: riderA._id, link: `/delivery/offers/${job._id}` }).lean(), Boolean);
    expect(note?.title).toMatch(/waiting near you/);

    const opened = await request(app).get(`/api/rider/deliveries/${job._id}`).set(as("riderA"));
    expect(opened.status).toBe(200);
    expect([opened.body.canTake, opened.body.online, opened.body.mine]).toEqual([true, false, false]);

    expect((await goOnline("riderA", NEAR_STORE)).status).toBe(200);
    expect((await request(app).post(`/api/rider/deliveries/${job._id}/accept`).set(as("riderA"))).status).toBe(200);
    expect((await request(app).get(`/api/rider/deliveries/${job._id}`).set(as("riderA"))).body.mine).toBe(true);
  });

  test("a rider working the store's district is woken even with no position yet", async () => {
    await Store.updateMany({ vendor: vendor._id }, { "address.city": "Gasabo" });
    expect((await request(app).patch("/api/rider/area").set(as("riderA")).send({ district: "Gasabo" })).status).toBe(200);
    await preparedOrder();
    const [job] = await Delivery.find({}).lean();
    expect((job.alerted || []).map(String)).toEqual([String(riderA._id)]);
  });

  test("no rider takes it: the seller is told and delivers it, earning the fee", async () => {
    const id = await preparedOrder();
    const fee = (await Order.findById(id)).shippingBreakdown[0].fee;
    const [job] = await Delivery.find({}).lean();
    // Too early: nobody is told yet.
    expect(await deliveryService.checkUnclaimed()).toBe(0);
    expect(await deliveryService.checkUnclaimed(new Date(Date.now() + 11 * 60 * 1000))).toBe(1);
    expect(await deliveryService.checkUnclaimed(new Date(Date.now() + 12 * 60 * 1000))).toBe(0);

    const took = await request(app).post(`/api/orders/vendor/${id}/self-deliver`).set(as("vendor"));
    expect(took.status).toBe(200);
    expect((await Delivery.findById(job._id)).status).toBe("CANCELLED");
    const saved = await Order.findById(id);
    expect(saved.shippingBreakdown[0].method).toBe("STANDARD");
    expect(saved.shippingBreakdown[0].fee).toBe(fee);
    // Now the seller moves it on, and no rider can take it.
    await readyUp(id);
    expect((await request(app).patch("/api/orders/vendor/status").set(as("vendor")).send({ orderId: id, status: "SHIPPED" })).status).toBe(200);
    expect((await request(app).get(`/api/rider/deliveries/${job._id}`).set(as("riderA"))).status).toBe(410);
    expect((await request(app).post(`/api/orders/vendor/${id}/self-deliver`).set(as("vendor"))).status).toBe(409);
  });

  test("the seller can't take a parcel back once a rider accepted it", async () => {
    expect((await goOnline("riderA", NEAR_STORE)).status).toBe(200);
    const id = await preparedOrder();
    const [job] = await Delivery.find({}).lean();
    expect((await request(app).post(`/api/rider/deliveries/${job._id}/accept`).set(as("riderA"))).status).toBe(200);
    const res = await request(app).post(`/api/orders/vendor/${id}/self-deliver`).set(as("vendor"));
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/already accepted/);
  });

  test("a buyer who typed the address but placed no pin still gets an Ikiguzi rider", async () => {
    const geocode = require("../../src/services/geocode.service");
    const realFetch = global.fetch;
    geocode._cache.clear();
    geocode.enableInTests(true);
    global.fetch = async () => ({ ok: true, json: async () => [{ display_name: "KG 11 Avenue, Remera, Gasabo, Rwanda", lat: String(BUYER.lat), lon: String(BUYER.lng) }] });
    try {
      expect((await goOnline("riderA", NEAR_STORE)).status).toBe(200);
      const { lat, lng, ...typed } = order.shippingAddress;
      const bought = await request(app).post("/api/orders/direct-checkout").set(as("buyer")).send({ ...order, shippingAddress: typed, items: [{ productId: String(product._id), quantity: 1 }] });
      expect(bought.status).toBe(201);
      const id = bought.body.order.id;
      expect((await request(app).post("/api/payments/pay").set(as("buyer")).send({ orderId: id, phoneNumber: "0788123456" })).body.status).toBe("SUCCESS");
      await preparing(id);
      const saved = await Order.findById(id);
      expect(saved.shippingBreakdown[0].method).toBe("RIDER");
      expect(Math.abs(saved.shippingAddress.lat - BUYER.lat) < 1e-6).toBe(true);
      const offers = await request(app).get("/api/rider/deliveries/available").set(as("riderA"));
      expect(offers.body.deliveries).toHaveLength(1);
    } finally {
      global.fetch = realFetch;
      geocode.enableInTests(false);
    }
  });

  test("nobody in range: a rider last seen a little farther is woken", async () => {
    // About 12 km from the store: past the 8 km offer range, inside twice it.
    expect((await goOnline("riderA", { lat: -2.0, lng: 30.02 })).status).toBe(200);
    await preparedOrder();
    const [job] = await Delivery.find({}).lean();
    expect((job.offers || []).length).toBe(0);
    expect((job.alerted || []).map(String)).toEqual([String(riderA._id)]);
  });

  test("the store's district comes from its pin when its address only says Kigali", async () => {
    const geocode = require("../../src/services/geocode.service");
    const realFetch = global.fetch;
    geocode._districtCache.clear();
    geocode.enableInTests(true);
    global.fetch = async (url) => ({ ok: true, json: async () => (String(url).includes("/reverse") ? { address: { county: "Gasabo", state: "Kigali City" } } : []) });
    try {
      expect((await request(app).patch("/api/rider/area").set(as("riderA")).send({ districts: ["Gasabo"] })).status).toBe(200);
      await preparedOrder();
      const [job] = await Delivery.find({}).lean();
      expect((job.alerted || []).map(String)).toEqual([String(riderA._id)]);
    } finally {
      global.fetch = realFetch;
      geocode.enableInTests(false);
    }
  });

  // ------------------------------------------------------------------ vehicles
  const makeRider = async (n, vehicleType) => {
    const user = await User.create({ Fullname: `Rider ${vehicleType} ${n}`, email: `r${n}@example.com`, password: "password123", phone: `07880007${String(n).padStart(2, "0")}`, gender: "male", role: "delivery", isOnboarded: true });
    await deliveryService.register(user, { vehicleType, plateNumber: "RAZ999Z", approved: true });
    tokens[`r${n}`] = jwt.sign({ userId: user._id }, secret);
    return user;
  };

  test("walking is not a vehicle: only bicycle, motorcycle and car register", async () => {
    const user = await User.create({ Fullname: "Walker", email: "walker@example.com", password: "password123", phone: "0788000799", gender: "male", role: "delivery", isOnboarded: true });
    const failure = async (body) => { try { await deliveryService.register(user, body); return null; } catch (e) { return e; } };
    expect((await failure({ vehicleType: "ON_FOOT" })).message).toMatch(/bicycle, motorcycle or car/);
    expect((await failure({ vehicleType: "ON_FOOT" })).statusCode).toBe(400);
    expect((await failure({})).message).toMatch(/Choose your vehicle/);
    expect((await Rider.findOne({ user: user._id }))).toBeNull();
  });

  test("the backend enforces the vendor's minimum vehicle (hierarchy bicycle < motorcycle < car)", async () => {
    await makeRider(10, "BICYCLE");
    await makeRider(11, "MOTORCYCLE");
    await makeRider(12, "CAR");
    const needs = async (minVehicle) => {
      const id = await paidOrder();
      await step(id, "ACCEPTED", { minVehicle });
      const [job] = await Delivery.find({ order: id });
      const list = async (who) => (await request(app).get("/api/rider/deliveries/available").set(as(who))).body.deliveries.map((d) => d.id);
      const claim = async (who) => (await request(app).post(`/api/rider/deliveries/${job._id}/accept`).set(as(who))).status;
      const result = { bicycle: [(await list("r10")).includes(String(job._id)), await claim("r10")], motorcycle: [(await list("r11")).includes(String(job._id)), await claim("r11")], car: [(await list("r12")).includes(String(job._id)), await claim("r12")] };
      return result;
    };
    // A car-only parcel: the bicycle and motorcycle riders don't see it and are refused when they force the request.
    expect(await needs("CAR")).toEqual({ bicycle: [false, 403], motorcycle: [false, 403], car: [true, 200] });
  });

  test("motorcycle and bicycle requirements: who may claim", async () => {
    await makeRider(10, "BICYCLE");
    await makeRider(11, "MOTORCYCLE");
    const idM = await paidOrder();
    await step(idM, "ACCEPTED", { minVehicle: "MOTORCYCLE" });
    const [jobM] = await Delivery.find({ order: idM });
    expect((await request(app).post(`/api/rider/deliveries/${jobM._id}/accept`).set(as("r10"))).status).toBe(403);
    expect((await request(app).post(`/api/rider/deliveries/${jobM._id}/accept`).set(as("r11"))).status).toBe(200);
    const idB = await paidOrder();
    await step(idB, "ACCEPTED", { minVehicle: "BICYCLE" });
    const [jobB] = await Delivery.find({ order: idB });
    expect((await request(app).get("/api/rider/deliveries/available").set(as("r10"))).body.deliveries.map((d) => d.id)).toEqual([String(jobB._id)]);
    expect((await request(app).post(`/api/rider/deliveries/${jobB._id}/accept`).set(as("r10"))).status).toBe(200);
  });

  test("the vendor raising the vehicle requirement releases a rider who can't carry it, before pickup only", async () => {
    await makeRider(10, "BICYCLE");
    const id = await paidOrder();
    await step(id, "ACCEPTED");
    const [job] = await Delivery.find({ order: id });
    expect((await request(app).post(`/api/rider/deliveries/${job._id}/accept`).set(as("r10"))).status).toBe(200);
    // A bicycle still fits a bicycle: same requirement is a no-op.
    expect((await request(app).patch(`/api/orders/vendor/${id}/vehicle`).set(as("vendor")).send({ vehicle: "BICYCLE" })).body.released).toBe(false);
    expect((await request(app).patch(`/api/orders/vendor/${id}/vehicle`).set(as("vendor")).send({ vehicle: "ON_FOOT" })).status).toBe(400);
    const changed = await request(app).patch(`/api/orders/vendor/${id}/vehicle`).set(as("vendor")).send({ vehicle: "MOTORCYCLE" });
    expect([changed.status, changed.body.released]).toEqual([200, true]);
    const back = await Delivery.findById(job._id);
    expect([back.status, back.rider, back.minVehicle]).toEqual(["READY_FOR_PICKUP", null, "MOTORCYCLE"]);
    // After physical pickup it can't change any more.
    await goOnline("riderA", NEAR_STORE);
    expect((await request(app).post(`/api/rider/deliveries/${job._id}/accept`).set(as("riderA"))).status).toBe(200);
    await step(id, "PROCESSING");
    await readyUp(id);
    expect((await collect(id)).status).toBe(200);
    const late = await request(app).patch(`/api/orders/vendor/${id}/vehicle`).set(as("vendor")).send({ vehicle: "CAR" });
    expect(late.status).toBe(409);
  });

  // ------------------------------------------------------------------ authority
  test("admins and delivery people cannot take the vendor's steps; only the audited intervention is open to an admin", async () => {
    const id = await paidOrder();
    for (const who of ["admin", "riderA", "buyer"]) {
      const res = await request(app).patch("/api/orders/vendor/status").set(as(who)).send({ orderId: id, status: "ACCEPTED" });
      expect([401, 403]).toContain(res.status);
      const byId = await request(app).patch(`/api/orders/${id}/status`).set(as(who)).send({ status: "ACCEPTED" });
      expect([401, 403]).toContain(byId.status);
    }
    expect((await request(app).patch(`/api/orders/${id}/deliver`).set(as("admin")).send({ deliveryOtp: "123456" })).status).toBe(403);
    expect((await request(app).post(`/api/orders/vendor/${id}/verify-pickup`).set(as("admin")).send({ code: "123456" })).status).toBe(403);
    expect((await request(app).post(`/api/orders/vendor/${id}/verify-pickup`).set(as("riderA")).send({ code: "123456" })).status).toBe(403);
    expect((await Order.findById(id)).orderStatus).toBe("CONFIRMED");
    // Another vendor's account can't move this order either.
    const other = await User.create({ Fullname: "Other Shop", companyName: "Other Shop", email: "other@example.com", password: "password123", phone: "0788000750", gender: "male", role: "vendor", isOnboarded: true });
    tokens.other = jwt.sign({ userId: other._id }, secret);
    expect((await request(app).patch("/api/orders/vendor/status").set(as("other")).send({ orderId: id, status: "ACCEPTED" })).status).toBe(403);
  });

  test("an admin's intervention needs a reason and is recorded with who, why and the status before and after", async () => {
    const OrderEvent = require("../../src/models/OrderEvent");
    expect((await goOnline("riderA", NEAR_STORE)).status).toBe(200);
    const id = await paidOrder();
    await preparing(id);
    const [job] = await Delivery.find({ order: id });
    await request(app).post(`/api/rider/deliveries/${job._id}/accept`).set(as("riderA"));
    await readyUp(id);
    const go = (body) => request(app).post(`/api/admin/orders/${id}/intervene`).set(as("admin")).send(body);
    expect((await go({ action: "CONFIRM_PICKUP" })).status).toBe(400);
    expect((await go({ action: "CONFIRM_PICKUP", reason: "short" })).status).toBe(400);
    expect((await request(app).post(`/api/admin/orders/${id}/intervene`).set(as("vendor")).send({ action: "CONFIRM_PICKUP", reason: "a long enough reason" })).status).toBe(403);
    const picked = await go({ action: "CONFIRM_PICKUP", reason: "Seller phone broke; confirmed by phone call" });
    expect([picked.status, picked.body.status]).toEqual([200, "PICKED_UP"]);
    expect((await Delivery.findById(job._id)).pickupCode).toBeNull();
    // Delivered without a code, only through the audited path; settlement still runs once.
    const delivered = await go({ action: "CONFIRM_DELIVERY", reason: "Buyer confirmed receipt by phone; code SMS failed" });
    expect([delivered.status, delivered.body.status, delivered.body.settlement]).toEqual([200, "DELIVERED", "SETTLED"]);
    expect((await go({ action: "RETRY_SETTLEMENT", reason: "checking the money again" })).status).toBe(409);
    expect((await Order.findById(id)).orderStatus).toBe("DELIVERED");
    const logged = await OrderEvent.find({ order: String(id), event: "ADMIN_INTERVENTION" }).sort({ createdAt: 1 }).lean();
    expect(logged.map((e) => [e.actorRole, e.fromStatus, e.toStatus])).toEqual([["super_admin", "ASSIGNED", "PICKED_UP"], ["super_admin", "PICKED_UP", "DELIVERED"]]);
    expect(logged[0].reason).toMatch(/Seller phone broke/);
    expect(String(logged[0].actor)).toBe(String((await User.findOne({ role: "super_admin" }))._id));
    // The recorded history can't be edited through the app's models: rows are append-only.
    let edited = true;
    try { await OrderEvent.updateOne({ _id: logged[0]._id }, { $set: { reason: "rewritten" } }); } catch { edited = false; }
    expect(edited).toBe(false);
  });

  // ------------------------------------------------------------------ codes
  test("pickup code: wrong tries lock it, it can't be guessed by repeating, and a rider can't use another rider's parcel", async () => {
    await makeRider(10, "CAR");
    const { id, deliveryId } = await acceptedParcel();
    const real = (await request(app).get("/api/rider/deliveries/active").set(as("riderA"))).body.delivery.pickupCode;
    const wrong = real === "111111" ? "222222" : "111111";
    for (let i = 0; i < 5; i += 1) expect((await request(app).post(`/api/orders/vendor/${id}/verify-pickup`).set(as("vendor")).send({ code: wrong })).status).toBe(400);
    // Locked: even the right code is refused now.
    const locked = await request(app).post(`/api/orders/vendor/${id}/verify-pickup`).set(as("vendor")).send({ code: real });
    expect(locked.status).toBe(423);
    expect((await Delivery.findById(deliveryId)).status).toBe("ASSIGNED");
    // Another rider never sees this parcel's code or can act on it.
    expect((await request(app).get(`/api/rider/deliveries/${deliveryId}`).set(as("r10"))).status).toBe(410);
    expect((await request(app).patch(`/api/rider/deliveries/${deliveryId}/status`).set(as("r10")).send({ status: "OUT_FOR_DELIVERY" })).status).toBe(404);
    expect((await request(app).post(`/api/rider/deliveries/${deliveryId}/release`).set(as("r10")).send({ reason: "not my parcel really" })).status).toBe(404);
    // An admin can confirm the pickup through the audited path.
    expect((await request(app).post(`/api/admin/orders/${id}/intervene`).set(as("admin")).send({ action: "CONFIRM_PICKUP", reason: "Pickup code locked after wrong tries; seller confirmed by phone" })).status).toBe(200);
  });

  test("the delivery code locks after five wrong tries and the pickup code never works as a delivery code", async () => {
    const { id, deliveryId } = await acceptedParcel();
    expect((await collect(id)).status).toBe(200);
    await request(app).patch(`/api/rider/deliveries/${deliveryId}/status`).set(as("riderA")).send({ status: "OUT_FOR_DELIVERY" });
    const { deliveryOtp } = await Order.findById(id);
    const wrong = deliveryOtp === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i += 1) expect((await request(app).post(`/api/rider/deliveries/${deliveryId}/confirm`).set(as("riderA")).send({ code: wrong })).status).toBe(400);
    expect((await request(app).post(`/api/rider/deliveries/${deliveryId}/confirm`).set(as("riderA")).send({ code: deliveryOtp })).status).toBe(423);
    expect((await Order.findById(id)).orderStatus).toBe("OUT_FOR_DELIVERY");
  });

  test("a delivery person can't read product photographs through any delivery endpoint", async () => {
    await goOnline("riderA", NEAR_STORE);
    const id = await paidOrder();
    await preparing(id);
    const [job] = await Delivery.find({ order: id });
    const seen = [];
    seen.push(JSON.stringify((await request(app).get("/api/rider/deliveries/available").set(as("riderA"))).body));
    seen.push(JSON.stringify((await request(app).get(`/api/rider/deliveries/${job._id}`).set(as("riderA"))).body));
    seen.push(JSON.stringify((await request(app).post(`/api/rider/deliveries/${job._id}/accept`).set(as("riderA"))).body));
    seen.push(JSON.stringify((await request(app).get("/api/rider/deliveries/active").set(as("riderA"))).body));
    seen.push(JSON.stringify((await request(app).get(`/api/rider/deliveries/${job._id}/navigation`).set(as("riderA"))).body));
    seen.push(JSON.stringify((await request(app).get("/api/rider/deliveries/history").set(as("riderA"))).body));
    for (const body of seen) expect(body).not.toMatch(/h\.png|mainImage|gallery|\.jpg|\.jpeg|\.webp/);
    // And a rider can't open the order itself (where the photographs live).
    expect((await request(app).get(`/api/orders/${id}`).set(as("riderA"))).status).toBe(403);
  });

  test("the admin's order list shows the whole order but never a delivery code", async () => {
    const id = await paidOrder();
    const list = await request(app).get("/api/orders").set(as("admin"));
    expect(list.status).toBe(200);
    const found = list.body.orders.find((o) => String(o._id || o.id) === String(id));
    expect(found.timeline).toHaveLength(8);
    expect(JSON.stringify(list.body)).not.toContain((await Order.findById(id)).deliveryOtp);
  });

  test("a delivery person created AFTER the order was accepted still sees it and can claim it", async () => {
    const id = await paidOrder();
    await preparing(id); // accepted and being prepared: nobody has signed up yet
    expect((await Delivery.countDocuments({ order: id }))).toBe(1);
    // A new account, registered and approved later, with no position, not online, never "offered" the parcel.
    const late = await makeRider(30, "MOTORCYCLE");
    const list = (await request(app).get("/api/rider/deliveries/available").set(as("r30"))).body;
    expect(list.deliveries).toHaveLength(1);
    expect(list.deliveries[0].orderNumber).toBe((await Order.findById(id)).orderNumber);
    expect(JSON.stringify(list)).not.toMatch(/h\.png|mainImage/);
    expect((await request(app).post(`/api/rider/deliveries/${list.deliveries[0].id}/accept`).set(as("r30"))).status).toBe(200);
    expect(String((await Delivery.findOne({ order: id })).rider)).toBe(String(late._id));
  });

  test("when a store can't use delivery people, the seller and admin are told why (and no delivery job exists)", async () => {
    await Store.updateMany({ vendor: vendor._id }, { riderDelivery: false });
    const id = await paidOrder();
    expect((await Order.findById(id)).shippingBreakdown[0].method).not.toBe("RIDER");
    await preparing(id);
    expect(await Delivery.countDocuments({ order: id })).toBe(0);
    for (const who of ["vendor", "admin"]) {
      const note = (await request(app).get(`/api/orders/${id}`).set(as(who))).body.order.deliveryNote;
      expect(note).toMatch(/Ikiguzi delivery is switched off for Kigali Gadgets/);
    }
    await makeRider(31, "CAR");
    expect((await request(app).get("/api/rider/deliveries/available").set(as("r31"))).body.deliveries).toHaveLength(0);
    // A store with no pin gets that reason instead.
    await Store.updateMany({ vendor: vendor._id }, { riderDelivery: true, pickupLat: null, pickupLng: null });
    expect((await request(app).get(`/api/orders/${id}`).set(as("vendor"))).body.order.deliveryNote).toMatch(/no pickup pin/);
    // A parcel delivery people carry has no such note.
    await Store.updateMany({ vendor: vendor._id }, { pickupLat: STORE.lat, pickupLng: STORE.lng });
    const ok = await paidOrder();
    expect((await request(app).get(`/api/orders/${ok}`).set(as("vendor"))).body.order.deliveryNote).toBeNull();
  });

  // ------------------------------------------------- who delivers a store's orders
  const storeOf = async () => Store.findOne({ vendor: vendor._id });
  const setDelivery = (who, storeId, body) => request(app).put(`/api/stores/mine/${storeId}/delivery`).set(as(who)).send(body);
  const methodOf = async (id) => (await Order.findById(id)).shippingBreakdown[0].method;

  test("the vendor's switch: only the owner can change it, it must be true/false, and turning it on needs the pickup pin", async () => {
    const store = await storeOf();
    expect((await setDelivery("vendor", store._id, { ikiguziDelivery: "yes" })).status).toBe(400);
    for (const who of ["buyer", "riderA", "admin"]) expect([401, 403]).toContain((await setDelivery(who, store._id, { ikiguziDelivery: false })).status);
    const other = await User.create({ Fullname: "Other Shop", companyName: "Other Shop", email: "other2@example.com", password: "password123", phone: "0788000751", gender: "male", role: "vendor", isOnboarded: true });
    tokens.other = jwt.sign({ userId: other._id }, secret);
    expect((await setDelivery("other", store._id, { ikiguziDelivery: false })).status).toBe(404); // not their store
    expect((await Store.findById(store._id)).riderDelivery).toBe(true);

    const off = await setDelivery("vendor", store._id, { ikiguziDelivery: false });
    expect([off.status, off.body.store.ikiguziDelivery]).toEqual([200, false]);
    expect((await Store.findById(store._id)).riderDelivery).toBe(false);
    await Store.updateMany({ _id: store._id }, { pickupLat: null, pickupLng: null });
    const noPin = await setDelivery("vendor", store._id, { ikiguziDelivery: true });
    expect(noPin.status).toBe(400);
    expect(noPin.body.message).toMatch(/pickup pin/);
    await Store.updateMany({ _id: store._id }, { pickupLat: STORE.lat, pickupLng: STORE.lng });
    expect((await setDelivery("vendor", store._id, { ikiguziDelivery: true })).body.store.ikiguziDelivery).toBe(true);
  });

  test("switch off: new orders are the seller's own delivery and no delivery person ever sees them; switch on: Ikiguzi delivery workers", async () => {
    const store = await storeOf();
    await goOnline("riderA", NEAR_STORE);
    await setDelivery("vendor", store._id, { ikiguziDelivery: false });
    const mine = await paidOrder();
    expect(await methodOf(mine)).toBe("STANDARD");
    await preparing(mine);
    expect(await Delivery.countDocuments({ order: mine })).toBe(0);
    expect((await request(app).get("/api/rider/deliveries/available").set(as("riderA"))).body.deliveries).toHaveLength(0);
    const asVendor = (await request(app).get(`/api/orders/${mine}`).set(as("vendor"))).body.order;
    expect([asVendor.deliveredBy.mode, asVendor.canUseIkiguziDelivery]).toEqual(["SELLER", false]);
    expect((await request(app).get(`/api/orders/${mine}`).set(as("admin"))).body.order.deliveredBy.label).toMatch(/seller delivers/i);

    await setDelivery("vendor", store._id, { ikiguziDelivery: true });
    const theirs = await paidOrder();
    expect(await methodOf(theirs)).toBe("RIDER");
    await preparing(theirs);
    expect(await Delivery.countDocuments({ order: theirs })).toBe(1);
    expect((await request(app).get("/api/rider/deliveries/available").set(as("riderA"))).body.deliveries).toHaveLength(1);
    expect((await request(app).get(`/api/orders/${theirs}`).set(as("admin"))).body.order.deliveredBy.mode).toBe("IKIGUZI");
    expect((await request(app).get(`/api/orders/${theirs}`).set(as("buyer"))).body.order.deliveredBy.mode).toBe("IKIGUZI");
  });

  test("switching off takes back unclaimed jobs at once, leaves claimed ones with their delivery person, and the backend refuses late claims", async () => {
    const store = await storeOf();
    await goOnline("riderA", NEAR_STORE);
    await Rider.updateOne({ user: riderB._id }, { $set: { status: "APPROVED" } });
    const first = await paidOrder();
    const second = await paidOrder();
    await preparing(first);
    await preparing(second);
    const jobFirst = await Delivery.findOne({ order: first });
    const jobSecond = await Delivery.findOne({ order: second });
    expect((await request(app).post(`/api/rider/deliveries/${jobFirst._id}/accept`).set(as("riderA"))).status).toBe(200);

    const off = await setDelivery("vendor", store._id, { ikiguziDelivery: false });
    expect([off.status, off.body.withdrawn, off.body.keptWithDeliveryPeople]).toEqual([200, 1, 1]);
    expect(off.body.message).toMatch(/taken back/);
    // The claimed job stays; the unclaimed one is cancelled, freed from its key and is now the seller's.
    expect((await Delivery.findById(jobFirst._id)).status).toBe("ASSIGNED");
    const gone = await Delivery.findById(jobSecond._id);
    expect([gone.status, gone.jobKey]).toEqual(["CANCELLED", null]);
    expect(await methodOf(second)).toBe("STANDARD");
    // Nobody can see or claim it any more, even by calling the API directly.
    expect((await request(app).get("/api/rider/deliveries/available").set(as("riderB"))).body.deliveries).toHaveLength(0);
    expect((await request(app).get(`/api/rider/deliveries/${jobSecond._id}`).set(as("riderB"))).status).toBe(410);
    expect((await request(app).post(`/api/rider/deliveries/${jobSecond._id}/accept`).set(as("riderB"))).status).toBeGreaterThanOrEqual(409);
    // The buyer was told, and the history records it.
    const OrderEvent = require("../../src/models/OrderEvent");
    expect((await OrderEvent.findOne({ order: String(second), event: "DELIVERY_METHOD_CHANGED" }))?.reason).toMatch(/switched Ikiguzi delivery off/);
  });

  test("if the seller turns Ikiguzi delivery off after checkout but before accepting, accepting makes no delivery job", async () => {
    const store = await storeOf();
    const id = await paidOrder();
    expect(await methodOf(id)).toBe("RIDER"); // priced as Ikiguzi delivery at checkout
    await Store.updateMany({ _id: store._id }, { riderDelivery: false });
    await preparing(id);
    expect(await Delivery.countDocuments({ order: id })).toBe(0);
    expect(await methodOf(id)).toBe("STANDARD");
  });

  test("no duplicate delivery jobs: repeated or simultaneous accepts and job creation make exactly one", async () => {
    const id = await paidOrder();
    const [a, b] = await Promise.all([step(id, "ACCEPTED"), step(id, "ACCEPTED")]);
    expect([a.status, b.status].filter((x) => x === 200)).toHaveLength(1);
    expect(await Delivery.countDocuments({ order: id, status: { $ne: "CANCELLED" } })).toBe(1);
    // Processing the same order again (a retry, a worker) changes nothing.
    const saved = await Order.findById(id);
    await Promise.all([deliveryService.sellerStarted(saved, [String(vendor._id)]), deliveryService.sellerStarted(saved, [String(vendor._id)]), deliveryService.createForOrder(saved, [String(vendor._id)], { ready: false })]);
    expect(await Delivery.countDocuments({ order: id })).toBe(1);
    // The database itself refuses a second live job for the parcel.
    let refused = false;
    try { await Delivery.create({ order: id, vendor: String(vendor._id), jobKey: `${id}:${vendor._id}`, pickupLat: 1, pickupLng: 1, pickupName: "x", dropLat: 1, dropLng: 1 }); } catch (e) { refused = e.code === 11000; }
    expect(refused).toBe(true);
  });

  test("two delivery people claiming at the same moment: exactly one gets it", async () => {
    await Rider.updateOne({ user: riderB._id }, { $set: { status: "APPROVED" } });
    const id = await paidOrder();
    await preparing(id);
    const [job] = await Delivery.find({ order: id });
    const results = await Promise.all(["riderA", "riderB"].map((who) => request(app).post(`/api/rider/deliveries/${job._id}/accept`).set(as(who))));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await Delivery.countDocuments({ order: id, status: "ASSIGNED" })).toBe(1);
  });

  test("access: a pending delivery person, one with too small a vehicle, and non-delivery accounts are all refused by the backend", async () => {
    const id = await paidOrder();
    await step(id, "ACCEPTED", { minVehicle: "CAR" });
    const [job] = await Delivery.find({ order: id });
    await makeRider(40, "BICYCLE");
    // Pending approval (riderB): refused. Too small: not listed, and the parcel itself is refused.
    expect((await request(app).get("/api/rider/deliveries/available").set(as("riderB"))).status).toBe(403);
    expect((await request(app).get("/api/rider/deliveries/available").set(as("r40"))).body.deliveries).toHaveLength(0);
    const peek = await request(app).get(`/api/rider/deliveries/${job._id}`).set(as("r40"));
    expect([peek.status, peek.body.delivery]).toEqual([403, undefined]);
    expect((await request(app).post(`/api/rider/deliveries/${job._id}/accept`).set(as("r40"))).status).toBe(403);
    for (const who of ["buyer", "vendor", "admin"]) expect([401, 403]).toContain((await request(app).get("/api/rider/deliveries/available").set(as(who))).status);
    // A car delivery person created after the order still sees it.
    await makeRider(41, "CAR");
    expect((await request(app).get("/api/rider/deliveries/available").set(as("r41"))).body.deliveries).toHaveLength(1);
  });

  test("an order the seller was delivering can be handed to Ikiguzi delivery workers, only by the seller, once, and never after it ships", async () => {
    const store = await storeOf();
    await setDelivery("vendor", store._id, { ikiguziDelivery: false });
    const id = await paidOrder();
    const fee = (await Order.findById(id)).shippingBreakdown[0].fee;
    await preparing(id);
    expect(await Delivery.countDocuments({ order: id })).toBe(0);
    const handOff = (who) => request(app).post(`/api/orders/vendor/${id}/ikiguzi-delivery`).set(as(who)).send({});
    // The store has Ikiguzi delivery off: refused with the reason.
    expect((await handOff("vendor")).status).toBe(409);
    await setDelivery("vendor", store._id, { ikiguziDelivery: true });
    expect((await request(app).get(`/api/orders/${id}`).set(as("vendor"))).body.order.canUseIkiguziDelivery).toBe(true);
    // Nobody but the seller: not an admin, not a delivery person, not another store.
    for (const who of ["admin", "riderA", "buyer"]) expect([401, 403]).toContain((await handOff(who)).status);
    const rival = await User.create({ Fullname: "Rival Shop", companyName: "Rival Shop", email: "rival@example.com", password: "password123", phone: "0788000752", gender: "male", role: "vendor", isOnboarded: true });
    tokens.rival = jwt.sign({ userId: rival._id }, secret);
    expect((await handOff("rival")).status).toBe(409); // another seller: this isn't their order
    expect(await methodOf(id)).toBe("STANDARD");

    const done = await handOff("vendor");
    expect([done.status, done.body.message]).toEqual([200, "Ikiguzi delivery people can now see and claim this order."]);
    expect(await methodOf(id)).toBe("RIDER");
    expect(await Delivery.countDocuments({ order: id, status: { $ne: "CANCELLED" } })).toBe(1);
    // Once only: a second call changes nothing and creates nothing.
    expect((await handOff("vendor")).status).toBe(409);
    expect(await Delivery.countDocuments({ order: id })).toBe(1);
    // The delivery fee the buyer paid is the delivery person's pay; the change is in the history.
    const job = await Delivery.findOne({ order: id });
    expect(job.fee).toBe(fee);
    const OrderEvent = require("../../src/models/OrderEvent");
    expect((await OrderEvent.findOne({ order: String(id), event: "DELIVERY_METHOD_CHANGED" }))?.actorRole).toBe("vendor");

    // It now runs the normal delivery-person flow, and the delivery person earns exactly that fee.
    await goOnline("riderA", NEAR_STORE);
    expect((await request(app).post(`/api/rider/deliveries/${job._id}/accept`).set(as("riderA"))).status).toBe(200);
    await readyUp(id);
    expect((await collect(id)).status).toBe(200);
    // After it left the store the delivery method can't change.
    expect((await handOff("vendor")).status).toBe(409);
    await request(app).patch(`/api/rider/deliveries/${job._id}/status`).set(as("riderA")).send({ status: "OUT_FOR_DELIVERY" });
    const { deliveryOtp } = await Order.findById(id);
    const delivered = await request(app).post(`/api/rider/deliveries/${job._id}/confirm`).set(as("riderA")).send({ code: deliveryOtp });
    expect([delivered.status, delivered.body.earned, delivered.body.settlement]).toEqual([200, fee, "SETTLED"]);
    expect((await VendorWallet.findOne({ vendor: riderA._id })).availableBalance).toBe(fee);
  });

  test("handing an order over is refused when the buyer's address can't be placed, and is never done automatically", async () => {
    const store = await storeOf();
    await setDelivery("vendor", store._id, { ikiguziDelivery: false });
    // An address with no pin; the map search is off in tests, so it can't be placed either.
    const { lat, lng, ...typed } = order.shippingAddress;
    const bought = await request(app).post("/api/orders/direct-checkout").set(as("buyer")).send({ ...order, shippingAddress: typed, items: [{ productId: String(product._id), quantity: 1 }] });
    const id = bought.body.order.id;
    await request(app).post("/api/payments/pay").set(as("buyer")).send({ orderId: id, phoneNumber: "0788123456" });
    await preparing(id);
    await setDelivery("vendor", store._id, { ikiguziDelivery: true });
    // Turning the store's switch on never converts an order that was already seller delivery.
    expect(await methodOf(id)).toBe("STANDARD");
    expect(await Delivery.countDocuments({ order: id })).toBe(0);
    const res = await request(app).post(`/api/orders/vendor/${id}/ikiguzi-delivery`).set(as("vendor")).send({});
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/can't be placed on the map/);
    expect(await methodOf(id)).toBe("STANDARD");
  });
});
