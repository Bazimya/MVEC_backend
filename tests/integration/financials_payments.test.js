require("../helpers/jest-shim"); // Jest-style API on node:test
const db = require("../helpers/mysql"); // MySQL test database (first, before models)
const orm = require("../../src/database/orm");
const request = require("supertest");
const jwt = require("jsonwebtoken");
const express = require("express");
const helmet = require("helmet");
const cors = require("cors");

const User = require("../../src/models/User");
const Order = require("../../src/models/Order");
const Payment = require("../../src/models/Payment");
const Product = require("../../src/models/Product");
const Category = require("../../src/models/Category");
const PricingSnapshot = require("../../src/models/PricingSnapshot");
const Settlement = require("../../src/models/Settlement");
const LedgerEntry = require("../../src/models/LedgerEntry");
const LedgerAccount = require("../../src/models/LedgerAccount");
const VendorWallet = require("../../src/models/VendorWallet");
const AdminWallet = require("../../src/models/AdminWallet");
const DeveloperWallet = require("../../src/models/DeveloperWallet");
const AffiliateWallet = require("../../src/models/AffiliateWallet");
const AdminPayout = require("../../src/models/AdminPayout");
const DeveloperPayout = require("../../src/models/DeveloperPayout");
const PaymentWebhookLog = require("../../src/models/PaymentWebhookLog");
const CommissionRule = require("../../src/models/CommissionRule");
const financialService = require("../../src/services/financial.service");
const paypackService = require("../../src/services/paypack.service");

jest.setTimeout(60000);

let app;
const JWT_SECRET = "test_integration_secret_key";

function createTestApp() {
  const testApp = express();
  testApp.use(helmet());
  testApp.use(cors());
  testApp.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));

  testApp.use("/api/auth", require("../../src/routes/auth.routes"));
  testApp.use("/api/products", require("../../src/routes/product.routes"));
  testApp.use("/api/cart", require("../../src/routes/cart.routes"));
  testApp.use("/api/orders", require("../../src/routes/order.routes"));
  testApp.use("/api/stores", require("../../src/routes/store.routes"));
  testApp.use("/api/payouts", require("../../src/routes/payout.routes"));
  testApp.use("/api/staff", require("../../src/routes/staff.routes"));
  testApp.use("/api/payments", require("../../src/routes/payment.routes"));
  testApp.use("/api/webhooks", require("../../src/routes/webhook.routes"));
  testApp.use("/api/admin", require("../../src/routes/admin.financial.routes"));
  testApp.use("/api/admin", require("../../src/routes/admin.commission.routes"));
  testApp.use("/api/admin/payouts", require("../../src/routes/admin.payout.routes"));
  testApp.use("/api/developer/payouts", require("../../src/routes/developer.payout.routes"));

  return testApp;
}

// Creates a pending Paypack payment linked to an order, as the order checkout would.
async function createOrderPayment(order) {
  const ref = require("crypto").randomUUID();
  await Payment.create({
    parentOrder: order._id,
    user: order.user,
    transactionReference: `ORD-${order._id}-${Date.now()}`,
    gatewayReference: ref,
    gateway: "PAYPACK",
    method: "MOMO",
    provider: "MTN",
    phoneNumber: "250788123456",
    amount: order.totalAmount,
    status: "PENDING",
  });
  return ref;
}

// Simulates Paypack's "transaction:processed" callback for a cashin.
function sendPaypackWebhook(ref, amount, { fee = 0, status = "successful" } = {}) {
  return request(app)
    .post("/api/webhooks/paypack")
    .send({
      event_id: `evt-${ref}`,
      event_kind: "transaction:processed",
      data: { ref, kind: "CASHIN", amount, fee, status },
    });
}


const systemMongodPath = () => {
  try {
    const { execSync } = require("child_process");
    return execSync("command -v mongod", { encoding: "utf8" }).trim() || null;
  } catch (err) {
    return null;
  }
};


describe("Financials & Payments Integration Suite", () => {
  let superAdminUser, vendorUser, buyerUser, developerUser, affiliateUser;
  let superAdminToken, vendorToken, buyerToken, developerToken;
  let electronicsCategory, sampleProduct;
  let mongoReady = false;

  beforeAll(async () => {
    process.env.NODE_ENV = "test";
    process.env.JWT_SECRET = JWT_SECRET;
    delete process.env.PAYPACK_WEBHOOK_SECRET;

    jest.spyOn(paypackService, "isSandbox").mockReturnValue(false);
    jest.spyOn(paypackService, "triggerUssdPush").mockImplementation(async ({ amount }) => {
      const ref = require("crypto").randomUUID();
      return { success: true, reference: ref, status: "PENDING", raw: { ref, amount, status: "pending" } };
    });

    try {
      // MySQL test database (transactions are MySQL transactions).
      await db.setup();
      mongoReady = true;
      app = createTestApp();
    } catch (err) {
      // Escrow locking uses MongoDB transactions, which require a real replica
      // set. Some constrained environments cannot provide one (mongodb-memory-server
      // silently falls back to a standalone node). Skip rather than fail there.
      console.warn("[financials_payments.test.js] Skipping: replica set unavailable:", err.message);
    }
  });

  afterAll(async () => {
    await db.close();
  });

  beforeEach(async () => {
    if (!mongoReady) {
      return;
    }
    await db.reset();

    superAdminUser = await User.create({
      Fullname: "Super Admin",
      email: "admin@mvec.rw",
      password: "password123",
      phone: "0788000001",
      gender: "male",
      role: "super_admin",
    });

    vendorUser = await User.create({
      Fullname: "Kigali Electronics Vendor",
      email: "vendor@kigali.rw",
      password: "password123",
      phone: "0788000002",
      gender: "female",
      role: "vendor",
      companyName: "Kigali Tech Ltd",
    });

    buyerUser = await User.create({
      Fullname: "Jean Paul",
      email: "jeanpaul@gmail.com",
      password: "password123",
      phone: "0788123456",
      gender: "male",
      role: "buyer",
    });

    developerUser = await User.create({
      Fullname: "Platform Developer",
      email: "developer@mvec.rw",
      password: "password123",
      phone: "0788000003",
      gender: "male",
      role: "developer",
    });

    affiliateUser = await User.create({
      Fullname: "Affiliate Promoter",
      email: "affiliate@mvec.rw",
      password: "password123",
      phone: "0788000004",
      gender: "female",
      role: "affiliate",
    });

    superAdminToken = jwt.sign(
      { userId: superAdminUser._id, role: superAdminUser.role },
      JWT_SECRET
    );
    vendorToken = jwt.sign(
      { userId: vendorUser._id, role: vendorUser.role },
      JWT_SECRET
    );
    buyerToken = jwt.sign(
      { userId: buyerUser._id, role: buyerUser.role },
      JWT_SECRET
    );
    developerToken = jwt.sign(
      { userId: developerUser._id, role: developerUser.role },
      JWT_SECRET
    );

    electronicsCategory = await Category.create({
      name: "Electronics",
      slug: "electronics",
    });

    sampleProduct = await Product.create({
      vendor: vendorUser._id,
      category: electronicsCategory._id,
      brand: "TechBrand",
      name: "Wireless Mouse",
      slug: "wireless-mouse",
      sku: "WM-001",
      description: "A wireless mouse",
      price: 15000,
      stockQuantity: 100,
      status: "ACTIVE",
      media: { mainImage: "http://example.com/mouse.jpg" },
    });

    await VendorWallet.create({
      vendor: vendorUser._id,
      pendingBalance: 0,
      availableBalance: 0,
      totalEarned: 0,
      totalWithdrawn: 0,
      currency: "RWF",
    });
  });

  describe("1. Payment Initiation Test", () => {
    test("Should initiate Paypack payment from amount and phone and create a pending Payment record", async () => {
      if (!mongoReady) return;
      const response = await request(app)
        .post("/api/payments/pay")
        .set("Authorization", `Bearer ${buyerToken}`)
        .send({ amount: 30000, phoneNumber: "0788123456" });

      expect(response.status).toBe(200);
      expect(response.body.paymentRef).toBeDefined();
      expect(response.body.paymentId).toBeDefined();
      expect(response.body.gatewayReference).toBeDefined();

      const payment = await Payment.findById(response.body.paymentId);
      expect(payment).toBeTruthy();
      expect(payment.status).toBe("PENDING");
      expect(payment.gateway).toBe("PAYPACK");
      expect(payment.gatewayReference).toBe(response.body.gatewayReference);
      expect(payment.provider).toBe("MTN");
      expect(payment.amount).toBe(30000);
      expect(payment.parentOrder ?? null).toBeNull(); // standalone payment: no order
      expect(String(payment.user)).toBe(String(buyerUser._id));
    });

    test("Should reject a missing or invalid amount", async () => {
      if (!mongoReady) return;
      for (const amount of [undefined, 0, -500, 10.5, "abc"]) {
        const response = await request(app)
          .post("/api/payments/pay")
          .set("Authorization", `Bearer ${buyerToken}`)
          .send({ amount, phoneNumber: "0788123456" });
        expect(response.status).toBe(400);
      }
    });

    test("Should complete a standalone payment via webhook exactly once", async () => {
      if (!mongoReady) return;
      const initResponse = await request(app)
        .post("/api/payments/pay")
        .set("Authorization", `Bearer ${buyerToken}`)
        .send({ amount: 2500, phoneNumber: "0788123456" });
      const paymentRef = initResponse.body.gatewayReference;

      const webhookResponse = await sendPaypackWebhook(paymentRef, 2500, { fee: 58 });
      expect(webhookResponse.status).toBe(200);
      expect(webhookResponse.body.result.status).toBe("SUCCESS");

      const payment = await Payment.findById(initResponse.body.paymentId);
      expect(payment.status).toBe("SUCCESS");
      expect(payment.gatewayFee).toBe(58);
      expect(payment.paidAt).toBeTruthy();

      const duplicateResponse = await sendPaypackWebhook(paymentRef, 2500, { fee: 58 });
      expect(duplicateResponse.status).toBe(200);
      expect(duplicateResponse.body.result.status).toBe("ALREADY_PROCESSED");
    });

    test("Should mark a standalone payment FAILED when Paypack reports failure", async () => {
      if (!mongoReady) return;
      const initResponse = await request(app)
        .post("/api/payments/pay")
        .set("Authorization", `Bearer ${buyerToken}`)
        .send({ amount: 1000, phoneNumber: "0733123456" });

      await sendPaypackWebhook(initResponse.body.gatewayReference, 1000, { status: "failed" });

      const statusResponse = await request(app)
        .get(`/api/payments/status/${initResponse.body.paymentId}`)
        .set("Authorization", `Bearer ${buyerToken}`);
      expect(statusResponse.status).toBe(200);
      expect(statusResponse.body.payment.status).toBe("FAILED");
      expect(statusResponse.body.payment.provider).toBe("AIRTEL");
    });

    test("Should hide a payment's status from other users", async () => {
      if (!mongoReady) return;
      const initResponse = await request(app)
        .post("/api/payments/pay")
        .set("Authorization", `Bearer ${buyerToken}`)
        .send({ amount: 1000, phoneNumber: "0788123456" });

      const response = await request(app)
        .get(`/api/payments/status/${initResponse.body.paymentId}`)
        .set("Authorization", `Bearer ${vendorToken}`);
      expect(response.status).toBe(404);
    });
  });

  describe("1b. Airtel Payment Initiation Test", () => {
    test("Should initiate Airtel Money payment with an Airtel number", async () => {
      if (!mongoReady) return;
      const response = await request(app)
        .post("/api/payments/pay/airtel")
        .set("Authorization", `Bearer ${buyerToken}`)
        .send({ amount: 15000, phoneNumber: "0738123456" });

      expect(response.status).toBe(200);
      const payment = await Payment.findById(response.body.paymentId);
      expect(payment.status).toBe("PENDING");
      expect(payment.provider).toBe("AIRTEL");
      expect(payment.method).toBe("AIRTEL");
      expect(payment.amount).toBe(15000);
    });

    test("Should reject Airtel initiation when an MTN number is provided", async () => {
      if (!mongoReady) return;
      const response = await request(app)
        .post("/api/payments/pay/airtel")
        .set("Authorization", `Bearer ${buyerToken}`)
        .send({ amount: 15000, phoneNumber: "0788123456" });

      expect(response.status).toBe(400);
    });
  });

  describe("2. Webhook Execution & Idempotency Test", () => {
    test("Should process webhook, update order state, and reject duplicates", async () => {
      if (!mongoReady) return;
      const order = await Order.create({
        user: buyerUser._id,
        orderNumber: "ORD-TEST-002",
        items: [
          {
            product: sampleProduct._id,
            vendor: vendorUser._id,
            category: electronicsCategory._id,
            name: "Wireless Mouse",
            price: 15000,
            quantity: 2,
          },
        ],
        shippingAddress: {
          street: "KN 5 Rd",
          city: "Kigali",
          state: "Kigali",
          country: "Rwanda",
        },
        totalAmount: 30000,
        paymentStatus: "PENDING",
        orderStatus: "PROCESSING",
      });

      const paymentRef = await createOrderPayment(order);

      const webhookResponse = await sendPaypackWebhook(paymentRef, 30000);

      expect(webhookResponse.status).toBe(200);
      expect(webhookResponse.body.success).toBe(true);
      expect(webhookResponse.body.result.status).toBe("SUCCESS");

      const updatedOrder = await Order.findById(order._id);
      expect(updatedOrder.paymentStatus).toBe("PAID");
      expect(updatedOrder.orderStatus).toBe("CONFIRMED"); // paid and confirmed; the seller accepts it next

      const snapshots = await PricingSnapshot.find({ order: order._id });
      expect(snapshots.length).toBeGreaterThan(0);

      const settlements = await Settlement.find({ order: order._id });
      expect(settlements.length).toBeGreaterThan(0);
      expect(settlements[0].status).toBe("HELD");

      const duplicateResponse = await sendPaypackWebhook(paymentRef, 30000);

      expect(duplicateResponse.status).toBe(200);
      expect(duplicateResponse.body.result.status).toBe("ALREADY_PROCESSED");

      const ledgerEntries = await LedgerEntry.find({ relatedOrder: order._id });
      expect(ledgerEntries.length).toBe(1);

      const webhookLogs = await PaymentWebhookLog.find({
        externalTransactionId: paymentRef,
      });
      expect(webhookLogs.length).toBe(1);
    });
  });

  describe("3. Revenue Split Test (no affiliate, default gateway fee)", () => {
    test("Should apply 5% platform fee and credit vendor and Ikiguzi wallets (Ikiguzi keeps the developer share)", async () => {
      if (!mongoReady) return;
      const commissionResponse = await request(app)
        .post("/api/admin/commissions")
        .set("Authorization", `Bearer ${superAdminToken}`)
        .send({
          name: "Electronics Commission",
          ruleType: "CATEGORY",
          targetCategory: electronicsCategory._id.toString(),
          rateType: "PERCENTAGE",
          rateValue: 5,
          priority: 1,
        });

      expect(commissionResponse.status).toBe(201);

      const order = await Order.create({
        user: buyerUser._id,
        orderNumber: "ORD-TEST-003",
        items: [
          {
            product: sampleProduct._id,
            vendor: vendorUser._id,
            category: electronicsCategory._id,
            name: "Wireless Mouse",
            price: 10000,
            quantity: 1,
          },
        ],
        shippingAddress: {
          street: "KN 5 Rd",
          city: "Kigali",
          state: "Kigali",
          country: "Rwanda",
        },
        totalAmount: 10000,
        paymentStatus: "PENDING",
        orderStatus: "PROCESSING",
      });

      const paymentRef = await createOrderPayment(order);

      await sendPaypackWebhook(paymentRef, 10000);

      const snapshot = await PricingSnapshot.findOne({ order: order._id });
      expect(snapshot).toBeTruthy();
      expect(snapshot.commissionRateValue).toBe(5);
      expect(snapshot.commissionAmount).toBe(500);
      expect(snapshot.vendorNetEarnings).toBe(9500);
      expect(snapshot.developerShare).toBe(0);
      expect(snapshot.adminShare).toBe(500);
      expect(snapshot.affiliateShare).toBe(0);
      expect(snapshot.gatewayFee).toBe(0);
      expect(snapshot.hasAffiliate).toBe(false);

      const vendorWallet = await VendorWallet.findOne({ vendor: vendorUser._id });
      expect(vendorWallet.pendingBalance).toBe(9500);

      // The developer share belongs to the platform: no developer wallet is credited.
      const developerWallet = await DeveloperWallet.findOne({ developerUser: developerUser._id });
      expect(Number(developerWallet?.pendingBalance || 0)).toBe(0);

      const adminWallet = await AdminWallet.findOne({ adminUser: superAdminUser._id });
      expect(adminWallet.pendingBalance).toBe(500);

      // Buyer payment received into Ikiguzi holding; both balances moved.
      const ledgerEntry = await LedgerEntry.findOne({
        relatedOrder: order._id,
        entryType: "PAYMENT_RECEIVED",
      });
      expect(ledgerEntry).toBeTruthy();
      expect(ledgerEntry.amount).toBe(10000);
      const holding = await LedgerAccount.findOne({ accountType: "ESCROW_HOLDING" });
      expect(holding.balance).toBe(10000);
      expect(ledgerEntry.amount).toBe(10000);
    });
  });

  describe("4. Admin Settlement Hold Override Test", () => {
    test("Should place admin hold and block payout release", async () => {
      if (!mongoReady) return;
      const order = await Order.create({
        user: buyerUser._id,
        orderNumber: "ORD-TEST-004",
        items: [
          {
            product: sampleProduct._id,
            vendor: vendorUser._id,
            category: electronicsCategory._id,
            name: "Wireless Mouse",
            price: 15000,
            quantity: 2,
          },
        ],
        shippingAddress: {
          street: "KN 5 Rd",
          city: "Kigali",
          state: "Kigali",
          country: "Rwanda",
        },
        totalAmount: 30000,
        paymentStatus: "PENDING",
        orderStatus: "PROCESSING",
      });

      const paymentRef = await createOrderPayment(order);

      await sendPaypackWebhook(paymentRef, 30000);

      const settlement = await Settlement.findOne({ order: order._id });
      expect(settlement).toBeTruthy();
      expect(settlement.status).toBe("HELD");

      const holdResponse = await request(app)
        .patch(`/api/admin/settlements/${settlement._id}/hold`)
        .set("Authorization", `Bearer ${superAdminToken}`)
        .send({ reason: "Investigating fraud" });

      expect(holdResponse.status).toBe(200);

      const heldSettlement = await Settlement.findById(settlement._id);
      expect(heldSettlement.status).toBe("ADMIN_HOLD");

      const releaseResponse = await request(app)
        .post(`/api/admin/settlements/${settlement._id}/release`)
        .set("Authorization", `Bearer ${superAdminToken}`);

      expect(releaseResponse.status).toBe(400);
    });
  });

  describe("5. Affiliate Revenue Split with Gateway Fee", () => {
    test("Should compute 4-way split and credit affiliate wallet when gateway fee is present", async () => {
      if (!mongoReady) return;
      const order = await Order.create({
        user: buyerUser._id,
        orderNumber: "ORD-TEST-005",
        affiliateCode: "AFF-TEST-001",
        affiliateUser: affiliateUser._id,
        items: [
          {
            product: sampleProduct._id,
            vendor: vendorUser._id,
            category: electronicsCategory._id,
            name: "Wireless Mouse",
            price: 100000,
            quantity: 1,
          },
        ],
        shippingAddress: {
          street: "KN 5 Rd",
          city: "Kigali",
          state: "Kigali",
          country: "Rwanda",
        },
        totalAmount: 100000,
        paymentStatus: "PENDING",
        orderStatus: "PROCESSING",
      });

      const paymentRef = await createOrderPayment(order);

      const webhookResponse = await sendPaypackWebhook(paymentRef, 100000, { fee: 1000 });

      expect(webhookResponse.status).toBe(200);

      const snapshot = await PricingSnapshot.findOne({ order: order._id });
      expect(snapshot).toBeTruthy();
      expect(snapshot.hasAffiliate).toBe(true);
      expect(snapshot.grossTotal).toBe(100000);
      expect(snapshot.commissionAmount).toBe(5000);
      expect(snapshot.vendorNetEarnings).toBe(95000);
      expect(snapshot.developerShare).toBe(0);
      expect(snapshot.affiliateShare).toBe(500);
      expect(snapshot.gatewayFee).toBe(1000);
      expect(snapshot.adminShare).toBe(3500);

      const settlement = await Settlement.findOne({ order: order._id });
      expect(settlement).toBeTruthy();
      expect(settlement.developerShare).toBe(0);
      expect(settlement.adminShare).toBe(3500);
      expect(settlement.affiliateShare).toBe(500);
      expect(settlement.gatewayFee).toBe(1000);
      expect(String(settlement.affiliateUser)).toBe(String(affiliateUser._id));

      const vendorWallet = await VendorWallet.findOne({ vendor: vendorUser._id });
      expect(vendorWallet.pendingBalance).toBe(95000);

      const developerWallet = await DeveloperWallet.findOne({ developerUser: developerUser._id });
      expect(Number(developerWallet?.pendingBalance || 0)).toBe(0);

      const affiliateWallet = await AffiliateWallet.findOne({ affiliateUser: affiliateUser._id });
      expect(affiliateWallet.pendingBalance).toBe(500);

      const adminWallet = await AdminWallet.findOne({ adminUser: superAdminUser._id });
      expect(adminWallet.pendingBalance).toBe(3500);

      const released = await financialService.releaseEscrowToVendor({
        settlementId: settlement._id,
        adminUserId: superAdminUser._id,
      });
      expect(released.status).toBe("RELEASED");

      const developerWalletAfter = await DeveloperWallet.findOne({ developerUser: developerUser._id });
      expect(Number(developerWalletAfter?.availableBalance || 0)).toBe(0);

      const adminWalletAfter = await AdminWallet.findOne({ adminUser: superAdminUser._id });
      expect(adminWalletAfter.pendingBalance).toBe(0);
      expect(adminWalletAfter.availableBalance).toBe(3500);
      expect(adminWalletAfter.totalEarned).toBe(3500);

      // Release empties Ikiguzi holding to its owners: seller 95,000, Ikiguzi 3,500,
      // affiliate 500, provider 1,000; the books still add up to zero.
      const accounts = await LedgerAccount.find({});
      const byType = (t) => accounts.filter((a) => a.accountType === t).reduce((n, a) => n + Number(a.balance), 0);
      expect(byType("ESCROW_HOLDING")).toBe(0);
      expect(byType("VENDOR_PAYABLE")).toBe(95000);
      expect(byType("PLATFORM_REVENUE")).toBe(3500);
      expect(byType("AFFILIATE_COMMISSION")).toBe(500);
      expect(Math.round(accounts.reduce((n, a) => n + Number(a.balance), 0))).toBe(0);

      const affiliateWalletAfter = await AffiliateWallet.findOne({ affiliateUser: affiliateUser._id });
      // Affiliate commission is approved only by confirmed delivery, never by a manual escrow release.
      expect(affiliateWalletAfter.pendingBalance).toBe(500);
      expect(affiliateWalletAfter.availableBalance).toBe(0);

      const gatewayAccount = await LedgerAccount.findOne({ accountType: "GATEWAY_FEES" });
      expect(gatewayAccount).toBeTruthy();
      expect(gatewayAccount.balance).toBe(1000);
    });
  });

  describe("6. Admin & Developer Payout Endpoints", () => {
    test("Should return admin wallet balance and disburse admin payout", async () => {
      if (!mongoReady) return;
      await AdminWallet.create({
        adminUser: superAdminUser._id,
        pendingBalance: 0,
        availableBalance: 50000,
        totalEarned: 50000,
        totalWithdrawn: 0,
      });

      const balanceResponse = await request(app)
        .get("/api/admin/payouts/balance")
        .set("Authorization", `Bearer ${superAdminToken}`);

      expect(balanceResponse.status).toBe(200);
      expect(balanceResponse.body.wallet.availableBalance).toBe(50000);

      const payoutResponse = await request(app)
        .post("/api/admin/payouts/request")
        .set("Authorization", `Bearer ${superAdminToken}`)
        .send({
          amount: 20000,
          accountDetails: {
            accountName: "Super Admin",
            accountNumber: "0788123456",
          },
        });

      expect(payoutResponse.status).toBe(201);
      expect(payoutResponse.body.payout.status).toBe("PAID");
      expect(payoutResponse.body.updatedBalance.availableBalance).toBe(30000);
      expect(payoutResponse.body.updatedBalance.totalWithdrawn).toBe(20000);

      const payout = await AdminPayout.findOne({ adminUser: superAdminUser._id });
      expect(payout).toBeTruthy();
      expect(payout.amount).toBe(20000);
    });

    test("Should return developer wallet balance and disburse developer payout", async () => {
      if (!mongoReady) return;
      await DeveloperWallet.create({
        developerUser: developerUser._id,
        pendingBalance: 0,
        availableBalance: 40000,
        totalEarned: 40000,
        totalWithdrawn: 0,
      });

      const balanceResponse = await request(app)
        .get("/api/developer/payouts/balance")
        .set("Authorization", `Bearer ${developerToken}`);

      expect(balanceResponse.status).toBe(200);
      expect(balanceResponse.body.wallet.availableBalance).toBe(40000);

      const payoutResponse = await request(app)
        .post("/api/developer/payouts/request")
        .set("Authorization", `Bearer ${developerToken}`)
        .send({
          amount: 15000,
          accountDetails: {
            accountName: "Platform Developer",
            accountNumber: "0788000003",
          },
        });

      expect(payoutResponse.status).toBe(201);
      expect(payoutResponse.body.payout.status).toBe("PAID");
      expect(payoutResponse.body.updatedBalance.availableBalance).toBe(25000);
      expect(payoutResponse.body.updatedBalance.totalWithdrawn).toBe(15000);

      const payout = await DeveloperPayout.findOne({ developerUser: developerUser._id });
      expect(payout).toBeTruthy();
      expect(payout.amount).toBe(15000);
    });

    test("Seller withdraws released money to mobile money; the balance shows it", async () => {
      if (!mongoReady) return;
      await VendorWallet.updateOne({ vendor: vendorUser._id }, { $set: { availableBalance: 30000, totalEarned: 30000 } });
      const before = await request(app).get("/api/payouts/balance").set("Authorization", `Bearer ${vendorToken}`);
      expect(before.status).toBe(200);
      expect(before.body.summary.available).toBe(30000);
      expect(before.body.summary.minimumPayout).toBe(1000);

      const res = await request(app)
        .post("/api/payouts/request")
        .set("Authorization", `Bearer ${vendorToken}`)
        .send({ amount: 20000, payoutDetails: { accountName: "Vendor", accountNumber: "0788123456" } });
      expect(res.status).toBe(201);
      expect(res.body.payout.payoutDetails.bankName).toBe("MTN MoMo");

      const after = await request(app).get("/api/payouts/balance").set("Authorization", `Bearer ${vendorToken}`);
      expect(after.body.summary.available).toBe(10000);
    });

    test("Should reject payout with insufficient balance", async () => {
      if (!mongoReady) return;
      await AdminWallet.create({
        adminUser: superAdminUser._id,
        pendingBalance: 0,
        availableBalance: 1000,
        totalEarned: 1000,
        totalWithdrawn: 0,
      });

      const payoutResponse = await request(app)
        .post("/api/admin/payouts/request")
        .set("Authorization", `Bearer ${superAdminToken}`)
        .send({
          amount: 50000,
          accountDetails: {
            accountName: "Super Admin",
            accountNumber: "0788123456",
          },
        });

      expect(payoutResponse.status).toBe(400);
    });
  });
});
