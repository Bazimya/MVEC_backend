const orm = require("../database/orm");
const bcrypt = require("bcryptjs");
const User = require("../models/User");
const crypto = require("crypto");
const Supplier = require("../models/Supplier");
const SupplierTeamMember = require("../models/SupplierTeamMember");
const SupplierTeamActivity = require("../models/SupplierTeamActivity");
const supplierAccess = require("../services/supplierAccess.service");
const SupplierReview = require("../models/SupplierReview");
const WholesaleOrder = require("../models/WholesaleOrder");
const VendorWallet = require("../models/VendorWallet");
const { Payout } = require("../models/Payout");
const { formatRwandanPhone } = require("../utils/momo.util");

const payoutMinimum = 50000;
const pendingPayoutStatuses = ["PENDING", "PROCESSING"];
const countedOrderStatuses = ["ESCROW_HELD", "SHIPPED", "DELIVERED", "CONFIRMED_RELEASED", "DISPUTED"];
const reviewableOrderStatuses = ["CONFIRMED_RELEASED", "DELIVERED"];

async function findSupplier(userId) {
  let supplier = await Supplier.findOne({ user: userId });
  if (!supplier) {
    const membership = await SupplierTeamMember.findOne({ user: userId, status: "ACTIVE" });
    if (membership) supplier = await Supplier.findById(membership.supplier);
  }
  if (!supplier) {
    const error = new Error("Supplier profile not found. Complete supplier onboarding first.");
    error.statusCode = 404;
    throw error;
  }
  return supplier;
}

function sendError(res, error) {
  const status = error.statusCode || (["ValidationError", "CastError"].includes(error.name) ? 400 : 500);
  if (status >= 500) console.error("Supplier dashboard API error:", error);
  return res.status(status).json({ message: error.message || "Supplier dashboard request failed." });
}

function limitFrom(query, fallback = 50, max = 100) {
  const value = Number.parseInt(query.limit, 10);
  return Number.isFinite(value) ? Math.max(1, Math.min(value, max)) : fallback;
}

function moneySeries(orders, start, end, range) {
  const bucketCount = range === "1y" ? 12 : range === "3m" ? 13 : 30;
  const bucketDays = range === "1y" ? null : range === "3m" ? 7 : 1;
  const buckets = Array.from({ length: bucketCount }, (_, index) => {
    const at = new Date(end);
    if (range === "1y") at.setMonth(at.getMonth() - (bucketCount - 1 - index), 1);
    else at.setDate(at.getDate() - (bucketCount - 1 - index) * bucketDays);
    at.setHours(0, 0, 0, 0);
    return { at, net: 0, units: 0 };
  });

  for (const order of orders) {
    const at = new Date(order.createdAt);
    let index;
    if (range === "1y") {
      index = (at.getFullYear() - buckets[0].at.getFullYear()) * 12 +
        at.getMonth() - buckets[0].at.getMonth();
    } else {
      index = Math.floor((at - buckets[0].at) / (bucketDays * 86400000));
    }
    if (index < 0 || index >= buckets.length || at < start || at > end) continue;
    const bucket = buckets[index];
    bucket.net += Number(order.totalAmount) || 0;
    bucket.units += (order.items || []).reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
  }
  return buckets;
}

function analyticsFor(orders, range, start, end) {
  const total = (rows) => rows.reduce((sum, order) => sum + (Number(order.totalAmount) || 0), 0);
  const currentOrders = orders.filter((order) => order.createdAt >= start && order.createdAt <= end);
  const duration = end.getTime() - start.getTime() + 1;
  const previousStart = new Date(start.getTime() - duration);
  const previousEnd = new Date(start.getTime() - 1);
  const previousOrders = orders.filter((order) =>
    order.createdAt >= previousStart && order.createdAt <= previousEnd,
  );
  const gross = total(currentOrders);
  const previousGross = total(previousOrders);
  const units = currentOrders.reduce(
    (sum, order) => sum + (order.items || []).reduce((lineSum, item) => lineSum + (Number(item.quantity) || 0), 0),
    0,
  );
  const categories = new Map();
  const products = new Map();
  for (const order of currentOrders) {
    for (const item of order.items || []) {
      const quantity = Number(item.quantity) || 0;
      const revenue = (Number(item.unitPrice) || 0) * quantity;
      const product = item.product && typeof item.product === "object" ? item.product : null;
      const category = product?.category?.name || product?.category?.title || "Uncategorised";
      const name = item.productName || product?.name || "Product";
      const categoryRow = categories.get(category) || { category, revenue: 0, units: 0 };
      categoryRow.revenue += revenue;
      categoryRow.units += quantity;
      categories.set(category, categoryRow);
      const productRow = products.get(name) || { name, category, units: 0, revenue: 0 };
      productRow.units += quantity;
      productRow.revenue += revenue;
      products.set(name, productRow);
    }
  }
  const percentChange = (current, previous) => previous === 0 ? 0 : (current - previous) / previous;

  return {
    range,
    grossSales: gross,
    commission: 0,
    netEarnings: gross,
    orderCount: currentOrders.length,
    unitsSold: units,
    averageOrderValue: currentOrders.length ? gross / currentOrders.length : 0,
    salesDelta: percentChange(gross, previousGross),
    earningsDelta: percentChange(gross, previousGross),
    orderDelta: percentChange(currentOrders.length, previousOrders.length),
    series: moneySeries(currentOrders, start, end, range),
    categories: [...categories.values()]
      .map((row) => ({ ...row, share: gross ? row.revenue / gross : 0 }))
      .sort((a, b) => b.revenue - a.revenue),
    topProducts: [...products.values()].sort((a, b) => b.units - a.units).slice(0, 10),
  };
}

function analyticsWindow(rawRange) {
  const range = ["30d", "3m", "1y"].includes(rawRange) ? rawRange : "30d";
  const end = new Date();
  const start = new Date(end);
  if (range === "1y") start.setFullYear(start.getFullYear() - 1);
  else if (range === "3m") start.setDate(start.getDate() - 90);
  else start.setDate(start.getDate() - 30);
  start.setHours(0, 0, 0, 0);
  return { range, start, end };
}

function deliveryStage(order) {
  if (order.status === "CONFIRMED_RELEASED" || order.status === "DELIVERED") return "DELIVERED";
  if (order.status === "SHIPPED") return "DISPATCHED";
  if (order.status === "DISPUTED" && order.shippedAt) return "DISPATCHED";
  return "CONFIRMED";
}

function shipmentJson(order) {
  const stage = deliveryStage(order);
  const milestones = [{ stage: "CONFIRMED", at: order.createdAt }];
  if (order.shippedAt) milestones.push({ stage: "DISPATCHED", at: order.shippedAt });
  if (order.deliveredAt || order.confirmedAt) {
    milestones.push({ stage: "DELIVERED", at: order.deliveredAt || order.confirmedAt });
  }
  const units = (order.items || []).reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
  return {
    id: order._id,
    orderNumber: order.orderNumber,
    buyer: order.vendor?.companyName || order.vendor?.Fullname || "Vendor",
    product: (order.items || []).map((item) => item.productName).filter(Boolean).join(", "),
    units,
    gross: order.totalAmount,
    net: order.totalAmount,
    destination: order.vendor?.companyName || order.vendor?.Fullname || "Destination not provided",
    stage,
    milestones,
    eta: null,
    deliveredAt: order.deliveredAt || order.confirmedAt || null,
    settledAt: order.status === "CONFIRMED_RELEASED" ? order.confirmedAt || order.updatedAt : null,
    holdReason: order.status === "DISPUTED" ? "This order is under dispute review." : null,
  };
}

function payoutJson(payout) {
  return {
    _id: payout._id,
    amount: payout.amount,
    method: payout.payoutMethod === "MOMO" ? "MTN_MOMO" : payout.payoutMethod === "AIRTEL" ? "AIRTEL_MONEY" : "BANK_TRANSFER",
    requestedAt: payout.createdAt,
    status: payout.status,
    destination: payout.payoutDetails?.accountNumber,
    note: payout.note || "",
    arrivedAt: payout.processedAt || null,
    payoutNumber: payout.payoutNumber,
    accountName: payout.payoutDetails?.accountName || "",
    bankName: payout.payoutDetails?.bankName || "",
    rejectionReason: payout.rejectionReason || "",
  };
}

function ledgerOrderEntries(orders) {
  const rows = [];
  for (const order of orders) {
    if (order.status === "PENDING_PAYMENT" || order.status === "CANCELLED") continue;
    const units = (order.items || []).reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
    rows.push({
      _id: `${order._id}-sale`,
      at: order.createdAt,
      kind: "SALE",
      amount: order.totalAmount,
      description: `Wholesale order ${order.orderNumber}`,
      orderNumber: order.orderNumber,
      units,
    });
    if (countedOrderStatuses.includes(order.status)) {
      rows.push({
        _id: `${order._id}-hold`,
        at: order.createdAt,
        kind: "ESCROW_HOLD",
        amount: order.totalAmount,
        description: `Funds held for ${order.orderNumber}`,
        orderNumber: order.orderNumber,
        units,
      });
    }
    if (order.status === "CONFIRMED_RELEASED") {
      rows.push({
        _id: `${order._id}-release`,
        at: order.confirmedAt || order.updatedAt,
        kind: "ESCROW_RELEASE",
        amount: order.totalAmount,
        description: `Escrow released for ${order.orderNumber}`,
        orderNumber: order.orderNumber,
        units,
      });
    }
  }
  return rows;
}

exports.getFinanceSummary = async (req, res) => {
  try {
    const userId = req.supplierUserId;
    const [orders, wallet, payouts, pendingPayouts] = await Promise.all([
      WholesaleOrder.find({ supplier: userId }).sort({ createdAt: -1 }).lean(),
      VendorWallet.findOne({ vendor: userId }).lean(),
      Payout.find({ vendor: userId, status: "PAID" }).sort({ processedAt: -1 }).limit(1).lean(),
      Payout.find({ vendor: userId, status: { $in: pendingPayoutStatuses } }).select("amount").lean(),
    ]);
    const now = new Date();
    const monthAgo = new Date(now);
    monthAgo.setDate(monthAgo.getDate() - 30);
    const availableOrders = orders.filter((order) => order.status !== "PENDING_PAYMENT" && order.status !== "CANCELLED");
    const grossSales = availableOrders.reduce((sum, order) => sum + (Number(order.totalAmount) || 0), 0);
    const escrowHeld = orders
      .filter((order) => countedOrderStatuses.includes(order.status) && order.status !== "CONFIRMED_RELEASED")
      .reduce((sum, order) => sum + (Number(order.totalAmount) || 0), 0);
    const releasedRecent = orders.filter((order) =>
      order.status === "CONFIRMED_RELEASED" && new Date(order.confirmedAt || order.updatedAt) >= monthAgo,
    );
    const currentPeriod = analyticsFor(availableOrders, "30d", monthAgo, now);
    const previousStart = new Date(monthAgo);
    previousStart.setDate(previousStart.getDate() - 30);
    const previousPeriod = analyticsFor(availableOrders, "30d", previousStart, new Date(monthAgo.getTime() - 1));
    const lastPayout = payouts[0];
    return res.json({
      summary: {
        grossSales,
        commission: 0,
        netEarnings: grossSales,
        escrowHeld,
        availablePayout: wallet?.availableBalance || 0,
        pendingPayouts: pendingPayouts.reduce((sum, payout) => sum + (Number(payout.amount) || 0), 0),
        commissionRate: 0,
        salesDelta: previousPeriod.grossSales === 0 ? 0 : (currentPeriod.grossSales - previousPeriod.grossSales) / previousPeriod.grossSales,
        earningsDelta: previousPeriod.netEarnings === 0 ? 0 : (currentPeriod.netEarnings - previousPeriod.netEarnings) / previousPeriod.netEarnings,
        series: currentPeriod.series,
        lastPayoutAt: lastPayout?.processedAt || null,
        releasedThisPeriod: releasedRecent.reduce((sum, order) => sum + (Number(order.totalAmount) || 0), 0),
      },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.getFinanceLedger = async (req, res) => {
  try {
    const limit = limitFrom(req.query, 50, 200);
    const kind = req.query.kind ? String(req.query.kind).toUpperCase() : null;
    const [orders, payouts] = await Promise.all([
      WholesaleOrder.find({ supplier: req.supplierUserId }).sort({ createdAt: -1 }).lean(),
      Payout.find({ vendor: req.supplierUserId }).sort({ createdAt: -1 }).lean(),
    ]);
    const rows = ledgerOrderEntries(orders);
    for (const payout of payouts) {
      rows.push({
        _id: payout._id,
        at: payout.processedAt || payout.createdAt,
        kind: "PAYOUT",
        amount: payout.amount,
        description: `Payout to ${payout.payoutDetails?.bankName || payout.payoutMethod}`,
        method: payout.payoutMethod,
        payoutMethod: payout.payoutMethod,
        payoutStatus: payout.status,
      });
    }
    const entries = rows
      .filter((entry) => !kind || entry.kind === kind)
      .sort((a, b) => new Date(b.at) - new Date(a.at))
      .slice(0, limit);
    return res.json({ entries });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.getPayouts = async (req, res) => {
  try {
    const payouts = await Payout.find({ vendor: req.supplierUserId })
      .sort({ createdAt: -1 })
      .limit(limitFrom(req.query, 30))
      .lean();
    return res.json({ payouts: payouts.map(payoutJson) });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.requestPayout = async (req, res) => {
  const amount = Number(req.body.amount);
  const destination = String(req.body.destination || "").trim();
  const method = String(req.body.method || "").toUpperCase();
  const payoutMethod = method === "AIRTEL_MONEY" ? "AIRTEL" : method === "BANK_TRANSFER" ? "BANK" : method === "MTN_MOMO" ? "MOMO" : null;
  if (!Number.isInteger(amount) || amount < payoutMinimum) {
    return res.status(400).json({ message: `Minimum payout is ${payoutMinimum} RWF.` });
  }
  if (!destination) return res.status(400).json({ message: "A payout destination is required." });
  if (!payoutMethod) return res.status(400).json({ message: "Choose a supported payout method." });
  let payoutDestination = destination;
  if (payoutMethod === "MOMO" || payoutMethod === "AIRTEL") {
    const phone = formatRwandanPhone(destination);
    if (!phone || (payoutMethod === "MOMO" && phone.provider !== "MTN") ||
        (payoutMethod === "AIRTEL" && phone.provider !== "AIRTEL")) {
      return res.status(400).json({ message: "The mobile number does not match the selected payout method." });
    }
    payoutDestination = phone.formattedNumber;
  }

  const session = await orm.startSession();
  try {
    let created;
    await session.withTransaction(async () => {
      const wallet = await VendorWallet.findOneAndUpdate(
        { vendor: req.supplierUserId, availableBalance: { $gte: amount } },
        { $inc: { availableBalance: -amount } },
        { new: true, session },
      );
      if (!wallet) {
        const current = await VendorWallet.findOne({ vendor: req.supplierUserId }).session(session);
        const available = current?.availableBalance || 0;
        const error = new Error(`Insufficient available balance. Available: ${available} RWF.`);
        error.statusCode = 400;
        throw error;
      }
      const [payout] = await Payout.create([{
        vendor: req.supplierUserId,
        payoutNumber: `SUP-${Date.now()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
        amount,
        payoutMethod,
        payoutDetails: {
          accountName: req.user.Fullname,
          accountNumber: payoutDestination,
          bankName: payoutMethod === "MOMO" ? "MTN MoMo" : payoutMethod === "AIRTEL" ? "Airtel Money" : "Bank transfer",
        },
        status: "PENDING",
        note: String(req.body.note || "").trim(),
      }], { session });
      created = payout;
    });
    // Mobile money is sent automatically (like seller withdrawals); a failed
    // transfer returns the money to the balance. Bank transfers go to an admin.
    if (payoutMethod === "MOMO" || payoutMethod === "AIRTEL") {
      await Payout.updateOne({ _id: created._id }, { $set: { status: "PROCESSING" } });
      await require("../services/disbursement.service").queue({
        kind: "VENDOR_PAYOUT", recipient: req.supplierUserId, phone: payoutDestination, amount,
        vendorPayout: created._id, idempotencyKey: `supplier-payout:${created._id}`,
      });
      const fresh = await Payout.findById(created._id).lean();
      return res.status(201).json({
        message: fresh?.status === "PAID" ? `${amount.toLocaleString("en-RW")} RWF was sent to ${payoutDestination}.` : `Sending ${amount.toLocaleString("en-RW")} RWF to ${payoutDestination}. You will get a message when it arrives.`,
        payout: payoutJson(fresh || created),
      });
    }
    require("../services/notification.service").adminAlert({
      title: `Supplier bank payout to send: ${amount.toLocaleString("en-RW")} RWF`,
      message: `${req.user.Fullname || "A supplier"} asked to be paid to ${payoutDestination}.`,
      link: "/admin/suppliers?tab=payouts",
    }).catch(() => {});
    return res.status(201).json({ message: "Bank payout requested. Ikiguzi sends it and you get a message when it is done.", payout: payoutJson(created) });
  } catch (error) {
    return sendError(res, error);
  } finally {
    await session.endSession();
  }
};

exports.getAnalytics = async (req, res) => {
  try {
    const { range, start, end } = analyticsWindow(String(req.query.range || "30d"));
    const orders = await WholesaleOrder.find({
      supplier: req.supplierUserId,
      status: { $nin: ["PENDING_PAYMENT", "CANCELLED"] },
      createdAt: { $gte: new Date(start.getTime() - (end.getTime() - start.getTime())), $lte: end },
    })
      .populate({ path: "items.product", select: "name category", populate: { path: "category", select: "name title" } })
      .lean();
    return res.json({ analytics: analyticsFor(orders, range, start, end) });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.getDeliveries = async (req, res) => {
  try {
    const orders = await WholesaleOrder.find({
      supplier: req.supplierUserId,
      status: { $nin: ["PENDING_PAYMENT", "CANCELLED"] },
    })
      .populate("vendor", "Fullname companyName")
      .sort({ createdAt: -1 })
      .limit(limitFrom(req.query, 40))
      .lean();
    return res.json({ deliveries: orders.map(shipmentJson) });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.getSettlements = async (req, res) => {
  try {
    const orders = await WholesaleOrder.find({
      supplier: req.supplierUserId,
      status: { $nin: ["PENDING_PAYMENT", "CANCELLED"] },
    }).sort({ createdAt: -1 }).limit(limitFrom(req.query, 60)).lean();
    const settlements = [];
    for (const order of orders) {
      settlements.push({
        _id: `${order._id}-hold`,
        at: order.createdAt,
        kind: "ESCROW_HOLD",
        amount: order.totalAmount,
        description: `Held for ${order.orderNumber}`,
        orderNumber: order.orderNumber,
      });
      if (order.status === "CONFIRMED_RELEASED") {
        const settledAt = order.confirmedAt || order.updatedAt;
        settlements.push({
          _id: `${order._id}-release`,
          at: settledAt,
          kind: "ESCROW_RELEASE",
          amount: order.totalAmount,
          description: `Released for ${order.orderNumber}`,
          orderNumber: order.orderNumber,
          expectedAt: settledAt,
          settledAt,
        });
      } else if (order.status === "DISPUTED") {
        settlements.push({
          _id: `${order._id}-release`,
          at: order.updatedAt,
          kind: "ESCROW_RELEASE",
          amount: order.totalAmount,
          description: `Release paused for ${order.orderNumber} while the dispute is reviewed`,
          orderNumber: order.orderNumber,
        });
      }
    }
    return res.json({ settlements });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.getDeliverySummary = async (req, res) => {
  try {
    const orders = await WholesaleOrder.find({
      supplier: req.supplierUserId,
      status: { $nin: ["PENDING_PAYMENT", "CANCELLED"] },
    }).lean();
    const now = new Date();
    const monthAgo = new Date(now);
    monthAgo.setDate(monthAgo.getDate() - 30);
    const delivered = orders.filter((order) => order.status === "CONFIRMED_RELEASED" || order.status === "DELIVERED");
    const released = delivered.filter((order) => new Date(order.confirmedAt || order.updatedAt) >= monthAgo);
    const inEscrow = orders
      .filter((order) => countedOrderStatuses.includes(order.status) && order.status !== "CONFIRMED_RELEASED")
      .reduce((sum, order) => sum + (Number(order.totalAmount) || 0), 0);
    return res.json({
      summary: {
        activeShipments: orders.filter((order) => !delivered.includes(order)).length,
        deliveredThisMonth: delivered.filter((order) => new Date(order.deliveredAt || order.confirmedAt || order.updatedAt) >= monthAgo).length,
        inEscrow,
        scheduled: 0,
        releasedThisPeriod: released.reduce((sum, order) => sum + (Number(order.totalAmount) || 0), 0),
        heldOrders: orders.filter((order) => order.status === "DISPUTED").length,
        onTimeRate: null,
        nextReleaseAt: null,
      },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.adminGetPayouts = async (req, res) => {
  try {
    const supplierUserIds = await Supplier.distinct("user");
    const payouts = await Payout.find({
      vendor: { $in: supplierUserIds },
      status: { $in: pendingPayoutStatuses },
      payoutMethod: "BANK", // mobile money payouts are sent automatically
    })
      .sort({ createdAt: 1 })
      .limit(limitFrom(req.query, 50))
      .lean();
    const suppliers = await Supplier.find({ user: { $in: payouts.map((p) => p.vendor) } }).select("user businessName").lean();
    const names = new Map(suppliers.map((x) => [String(x.user), x.businessName]));
    return res.json({ payouts: payouts.map((p) => ({ ...payoutJson(p), supplierName: names.get(String(p.vendor)) || "" })) });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.adminUpdatePayout = async (req, res) => {
  const status = String(req.body.status || "").toUpperCase();
  if (!["PROCESSING", "PAID", "REJECTED", "FAILED"].includes(status)) {
    return res.status(400).json({ message: "Choose PROCESSING, PAID, REJECTED, or FAILED." });
  }
  const session = await orm.startSession();
  try {
    let updated;
    await session.withTransaction(async () => {
      const payout = await Payout.findById(req.params.id).session(session);
      if (payout && payout.payoutMethod !== "BANK") {
        const error = new Error("Mobile money payouts are sent automatically. See Refunds & Withdrawals if one failed.");
        error.statusCode = 409;
        throw error;
      }
      if (!payout || !payout.payoutNumber.startsWith("SUP-")) {
        const error = new Error("Supplier payout request not found.");
        error.statusCode = 404;
        throw error;
      }
      if (!pendingPayoutStatuses.includes(payout.status)) {
        const error = new Error(`A ${payout.status} payout cannot be updated.`);
        error.statusCode = 409;
        throw error;
      }
      if (status === "PROCESSING" && payout.status !== "PENDING") {
        const error = new Error("Only pending payouts can move to processing.");
        error.statusCode = 409;
        throw error;
      }
      if (status === "PAID") {
        await VendorWallet.updateOne(
          { vendor: payout.vendor },
          { $inc: { totalWithdrawn: payout.amount } },
          { session },
        );
        await require("../services/ledger.service").payoutSent({ fromType: "VENDOR_PAYABLE", ownerId: payout.vendor, amount: payout.amount, reference: payout.payoutNumber, description: `Supplier payout sent (${payout.payoutNumber})`, session });
        payout.processedAt = new Date();
      } else if (status === "REJECTED" || status === "FAILED") {
        await VendorWallet.updateOne(
          { vendor: payout.vendor },
          { $inc: { availableBalance: payout.amount } },
          { session },
        );
        payout.rejectionReason = String(req.body.reason || "").trim();
      }
      payout.status = status;
      await payout.save({ session });
      updated = payout;
    });
    const words = { PROCESSING: "is being sent", PAID: "was sent", REJECTED: "was declined", FAILED: "failed and the money is back in your balance" };
    await require("../services/notification.service").supplierUpdate(updated.vendor, {
      title: `Payout ${updated.payoutNumber} ${words[status]}`,
      message: updated.rejectionReason || "",
      link: "/supplier/payments",
    });
    return res.json({ payout: payoutJson(updated) });
  } catch (error) {
    return sendError(res, error);
  } finally {
    await session.endSession();
  }
};

// ─── Team / Staff ────────────────────────────────────────────────────────────
// Same experience as the seller's Team page (controllers/staff.controller.js),
// with supplier roles and access (services/supplierAccess.service.js). Every
// query is scoped to the caller's own supplier (findSupplier), never to an id
// from the request. The owner always may; a team member needs "team" access
// (route guard), can't change themselves, and can only manage people whose
// access they have themselves (so they can't take over a broader account).

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const roleLabel = (role) => supplierAccess.ROLE_LABEL[role] || role;

/** "0788123456" for a valid Rwandan mobile number, null otherwise. */
function cleanPhone(value) {
  const formatted = formatRwandanPhone(String(value || "").trim());
  return formatted ? `0${formatted.slice(3)}` : null;
}

function memberDto(member) {
  const permissions = supplierAccess.permissionsOf(member);
  return {
    _id: member._id,
    id: member._id,
    name: member.fullName,
    fullName: member.fullName,
    email: member.email || "",
    phone: member.phone || null,
    role: member.role,
    status: member.status,
    active: member.status === "ACTIVE",
    permissions,
    permissionsMap: supplierAccess.asMap(permissions),
    customized: !supplierAccess.sameAsPreset(member.role, permissions),
    lastActiveAt: member.lastActiveAt || null,
    createdAt: member.createdAt,
  };
}

/** Why the caller may not manage `target` (or hand out `nextPermissions`), or null. */
function teamActorProblem(req, target, nextPermissions) {
  const actor = req.supplierMember;
  if (!actor) return null; // the owner
  if (target && String(target._id) === String(actor._id)) return "You can't change your own access. Ask the account owner.";
  const mine = supplierAccess.permissionsOf(actor);
  if (target && supplierAccess.permissionsOf(target).some((k) => !mine.includes(k))) {
    return "This team member has access you don't have. Ask the account owner.";
  }
  if (nextPermissions && nextPermissions.some((k) => !mine.includes(k))) return "You can only give access you have yourself.";
  return null;
}

function logTeam(req, supplier, member, action, detail = "") {
  return SupplierTeamActivity.create({
    supplier: supplier._id,
    user: req.user._id,
    actorMember: req.supplierMember?._id,
    member: member?._id,
    action,
    detail: String(detail).slice(0, 300),
  }).catch((error) => console.error("Supplier team activity not saved:", error.message));
}

async function findMember(req, supplier) {
  if (!orm.Types.ObjectId.isValid(req.params.memberId)) return null;
  return SupplierTeamMember.findOne({ _id: req.params.memberId, supplier: supplier._id });
}

exports.getTeam = async (req, res) => {
  try {
    const supplier = await findSupplier(req.user._id);
    const [members, owner] = await Promise.all([
      SupplierTeamMember.find({ supplier: supplier._id }).sort({ createdAt: 1 }).lean(),
      User.findById(supplier.user).select("Fullname email phone createdAt"),
    ]);
    const ownerRow = {
      _id: supplier.user,
      name: owner?.Fullname || supplier.businessName,
      fullName: owner?.Fullname || supplier.businessName,
      email: owner?.email || supplier.email || "",
      phone: owner?.phone || supplier.phone || null,
      role: "OWNER",
      status: "ACTIVE",
      active: true,
      permissions: supplierAccess.KEYS,
      createdAt: owner?.createdAt,
    };
    const staff = [ownerRow, ...members.map(memberDto)];
    const actor = req.supplierMember;
    return res.json({
      staff,
      members: staff, // older clients
      roles: supplierAccess.ROLES.map((key) => ({ key, label: roleLabel(key), permissions: supplierAccess.ROLE_PRESETS[key] })),
      permissions: supplierAccess.PERMISSIONS.map(([key, label]) => ({ key, label })),
      viewer: actor ? { staffId: actor._id, permissionsMap: supplierAccess.asMap(supplierAccess.permissionsOf(actor)) } : { owner: true },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.getTeamSummary = async (req, res) => {
  try {
    const supplier = await findSupplier(req.user._id);
    const members = await SupplierTeamMember.find({ supplier: supplier._id }).lean();
    const weekAgo = Date.now() - 7 * 86400000;
    return res.json({
      summary: {
        // The owner is not counted, as on the Team page.
        total: members.length,
        active: members.filter((m) => m.status === "ACTIVE").length,
        invited: members.filter((m) => m.status === "INVITED").length,
        suspended: members.filter((m) => m.status === "SUSPENDED").length,
        activeThisWeek: members.filter((m) => m.lastActiveAt && new Date(m.lastActiveAt).getTime() >= weekAgo).length,
      },
    });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.addTeamMember = async (req, res) => {
  let createdUser;
  try {
    const supplier = await findSupplier(req.user._id);
    const fullName = String(req.body.name ?? req.body.fullName ?? "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const phone = cleanPhone(req.body.phone);
    const password = req.body.password;
    const role = String(req.body.role || "VIEWER").toUpperCase();

    if (!fullName) return res.status(400).json({ message: "Enter the team member's full name." });
    if (!EMAIL_RE.test(email)) return res.status(400).json({ message: "Enter a valid email address. They use it to sign in." });
    if (!phone) return res.status(400).json({ message: "Enter a valid Rwandan mobile number, for example 0788 123 456." });
    if (typeof password !== "string" || password.length < 8) return res.status(400).json({ message: "The temporary password must be at least 8 characters." });
    if (!supplierAccess.ROLES.includes(role)) return res.status(400).json({ message: "Choose a supported staff role." });

    const permissions = supplierAccess.normalize(role, req.body.permissions);
    const problem = teamActorProblem(req, null, permissions);
    if (problem) return res.status(403).json({ message: problem });

    const [byEmail, byPhone] = await Promise.all([
      User.findOne({ email }).select("+isSupplierStaff"),
      User.findOne({ phone }).select("_id"),
    ]);
    // Someone removed from a supplier team earlier can be added back with the same email.
    const returning = byEmail && byEmail.isSupplierStaff && !(await SupplierTeamMember.exists({ user: byEmail._id }));
    if (byEmail && !returning) return res.status(409).json({ message: "An account with this email already exists." });
    if (byPhone && String(byPhone._id) !== String(byEmail?._id)) return res.status(409).json({ message: "An account with this phone number already exists." });

    let user;
    if (returning) {
      byEmail.Fullname = fullName;
      byEmail.phone = phone;
      byEmail.password = await bcrypt.hash(password, 10);
      byEmail.lastPasswordChangeAt = new Date();
      byEmail.status = "ACTIVE";
      byEmail.companyName = supplier.businessName;
      await byEmail.save();
      user = byEmail;
    } else {
      createdUser = await User.create({
        Fullname: fullName, email, phone, password: await bcrypt.hash(password, 10), gender: "other",
        role: "supplier", companyName: supplier.businessName, isSupplierStaff: true, status: "ACTIVE",
      });
      user = createdUser;
    }
    const member = await SupplierTeamMember.create({
      supplier: supplier._id, user: user._id, fullName, phone, email, role, permissions, status: "ACTIVE",
    });
    await logTeam(req, supplier, member, "Added a team member", `${fullName} · ${roleLabel(role)}`);
    return res.status(201).json({
      message: returning ? "Team member added back with a new password." : "Staff account created successfully.",
      member: memberDto(member),
    });
  } catch (error) {
    if (createdUser) await User.deleteOne({ _id: createdUser._id }).catch(() => {});
    if (error.code === 11000 || error.name === "SequelizeUniqueConstraintError") {
      return res.status(409).json({ message: "An account with this email or phone number already exists." });
    }
    return sendError(res, error);
  }
};

exports.updateTeamMember = async (req, res) => {
  try {
    const supplier = await findSupplier(req.user._id);
    const member = await findMember(req, supplier);
    if (!member) return res.status(404).json({ message: "Team member not found." });
    const targetProblem = teamActorProblem(req, member);
    if (targetProblem) return res.status(403).json({ message: targetProblem });

    const changes = [];
    const userSet = {};
    if (req.body.email !== undefined && String(req.body.email).trim().toLowerCase() !== String(member.email || "").toLowerCase()) {
      return res.status(400).json({ message: "The email is their login and can't be changed. Remove them and add them again with the new email." });
    }
    const nameIn = req.body.name ?? req.body.fullName;
    if (nameIn !== undefined || req.body.phone !== undefined) {
      const name = String(nameIn ?? member.fullName).trim();
      if (!name) return res.status(400).json({ message: "Name can't be empty." });
      let phone = member.phone;
      if (req.body.phone !== undefined) {
        phone = cleanPhone(req.body.phone);
        if (!phone) return res.status(400).json({ message: "Enter a valid Rwandan mobile number, for example 0788 123 456." });
        const taken = await User.findOne({ phone }).select("_id");
        if (taken && String(taken._id) !== String(member.user)) return res.status(409).json({ message: "An account with this phone number already exists." });
      }
      if (name !== member.fullName || phone !== member.phone) {
        member.fullName = name;
        member.phone = phone;
        Object.assign(userSet, { Fullname: name, phone });
        changes.push(["Edited team member details", name]);
      }
    }

    if (req.body.role !== undefined) {
      const role = String(req.body.role).toUpperCase();
      if (!supplierAccess.ROLES.includes(role)) return res.status(400).json({ message: "Choose a supported staff role." });
      if (role !== member.role) {
        changes.push(["Changed a team member's role", `${member.fullName}: ${roleLabel(member.role)} → ${roleLabel(role)}`]);
        member.role = role;
        // A new role starts from its preset unless access is sent too.
        if (req.body.permissions === undefined) member.permissions = supplierAccess.normalize(role);
      }
    }
    if (req.body.permissions !== undefined) {
      const before = supplierAccess.permissionsOf(member);
      const next = supplierAccess.normalize(member.role, req.body.permissions);
      member.permissions = next;
      if (before.join() !== next.join()) {
        const label = Object.fromEntries(supplierAccess.PERMISSIONS);
        changes.push(["Changed a team member's access", `${member.fullName}: ${next.map((k) => label[k].split(/[(&,]/)[0].trim()).join(", ") || "view only"}`]);
      }
    }
    const grantProblem = teamActorProblem(req, null, supplierAccess.permissionsOf(member));
    if (grantProblem) return res.status(403).json({ message: grantProblem });

    if (req.body.status !== undefined || req.body.active !== undefined) {
      const active = req.body.active !== undefined ? req.body.active === true : String(req.body.status).toUpperCase() === "ACTIVE";
      if (req.body.active === undefined && !["ACTIVE", "SUSPENDED"].includes(String(req.body.status).toUpperCase())) {
        return res.status(400).json({ message: "Choose a supported staff status." });
      }
      const status = active ? "ACTIVE" : "SUSPENDED";
      if (status !== member.status) {
        member.status = status;
        userSet.status = active ? "ACTIVE" : "SUSPEND";
        changes.push(active ? ["Restored a team member's access", member.fullName] : ["Suspended a team member", member.fullName]);
      }
    }

    await member.save();
    if (member.user && Object.keys(userSet).length) {
      await User.updateOne({ _id: member.user, isSupplierStaff: true }, { $set: userSet });
    }
    for (const [action, detail] of changes) await logTeam(req, supplier, member, action, detail);
    return res.json({ message: "Team member updated.", member: memberDto(member) });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.removeTeamMember = async (req, res) => {
  try {
    const supplier = await findSupplier(req.user._id);
    const member = await findMember(req, supplier);
    if (!member) return res.status(404).json({ message: "Team member not found." });
    const problem = teamActorProblem(req, member);
    if (problem) return res.status(403).json({ message: problem });

    await SupplierTeamMember.deleteOne({ _id: member._id });
    // Their login stops working at once (and every open session ends).
    if (member.user) {
      await User.updateOne({ _id: member.user, isSupplierStaff: true }, { $set: { status: "SUSPEND", tokensValidAfter: new Date() } });
    }
    await logTeam(req, supplier, member, "Removed a team member", member.fullName);
    return res.json({ message: "Team member removed." });
  } catch (error) {
    return sendError(res, error);
  }
};

// @route POST /api/suppliers/me/team/:memberId/password
exports.resetTeamPassword = async (req, res) => {
  try {
    const { password } = req.body;
    if (typeof password !== "string" || password.length < 8) {
      return res.status(400).json({ message: "The new password must be at least 8 characters." });
    }
    const supplier = await findSupplier(req.user._id);
    const member = await findMember(req, supplier);
    if (!member || !member.user) return res.status(404).json({ message: "Team member not found." });
    const problem = teamActorProblem(req, member);
    if (problem) return res.status(403).json({ message: problem });
    // A new password also ends their open sessions.
    await User.updateOne(
      { _id: member.user, isSupplierStaff: true },
      { $set: { password: await bcrypt.hash(password, 10), lastPasswordChangeAt: new Date() } },
    );
    await logTeam(req, supplier, member, "Set a new password for a team member", member.fullName);
    return res.json({ message: "Password reset. Share the new password with your team member securely." });
  } catch (error) {
    return sendError(res, error);
  }
};

// @route GET /api/suppliers/me/team/activity?memberId=&limit=
exports.getTeamActivity = async (req, res) => {
  try {
    const supplier = await findSupplier(req.user._id);
    const filter = { supplier: supplier._id };
    const memberId = req.query.memberId || req.query.staffId;
    // One member's activity: what they did and what was done to their access.
    if (memberId && orm.Types.ObjectId.isValid(memberId)) filter.$or = [{ actorMember: memberId }, { member: memberId }];
    const rows = await SupplierTeamActivity.find(filter)
      .sort({ createdAt: -1 })
      .limit(limitFrom(req.query, 50, 200))
      .populate("user", "Fullname email")
      .lean();
    return res.json({
      activity: rows.map((a) => ({
        id: a._id,
        staffId: a.actorMember || null,
        memberId: a.member || null,
        byOwner: !a.actorMember,
        name: a.user?.Fullname || (a.actorMember ? "Team member" : "Account owner"),
        action: a.action,
        detail: a.detail || "",
        path: a.path || "",
        at: a.createdAt,
      })),
    });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.getReviews = async (req, res) => {
  try {
    const supplier = await findSupplier(req.user._id);
    const reviews = await SupplierReview.find({ supplier: supplier._id })
      .populate("vendor", "Fullname companyName")
      .populate("wholesaleOrder", "orderNumber")
      .sort({ createdAt: -1 })
      .limit(limitFrom(req.query, 50))
      .lean();
    return res.json({
      reviews: reviews.map((review) => ({
        _id: review._id,
        author: review.vendor?.companyName || review.vendor?.Fullname || "Vendor",
        rating: review.rating,
        comment: review.comment,
        createdAt: review.createdAt,
        orderNumber: review.wholesaleOrder?.orderNumber,
        reply: review.reply || null,
      })),
    });
  } catch (error) {
    return sendError(res, error);
  }
};

exports.createSupplierReview = async (req, res) => {
  try {
    const supplier = await Supplier.findById(req.params.supplierId);
    if (!supplier) return res.status(404).json({ message: "Supplier not found." });
    const rating = Number(req.body.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ message: "Rating must be a whole number from 1 to 5." });
    }
    const order = await WholesaleOrder.findOne({
      supplier: supplier.user,
      vendor: req.user._id,
      status: { $in: reviewableOrderStatuses },
    }).sort({ confirmedAt: -1, updatedAt: -1 });
    if (!order) return res.status(403).json({ message: "A completed wholesale order is required to review this supplier." });
    const review = await SupplierReview.create({
      supplier: supplier._id,
      vendor: req.user._id,
      wholesaleOrder: order._id,
      rating,
      comment: String(req.body.comment || "").trim(),
    });
    const aggregate = await SupplierReview.aggregate([
      { $match: { supplier: supplier._id } },
      { $group: { _id: null, average: { $avg: "$rating" } } },
    ]);
    supplier.ratingAvg = aggregate[0]?.average || 0;
    await supplier.save();
    return res.status(201).json({
      review: {
        _id: review._id,
        author: req.user.companyName || req.user.Fullname,
        rating: review.rating,
        comment: review.comment,
        createdAt: review.createdAt,
        orderNumber: order.orderNumber,
        reply: review.reply || null,
      },
    });
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ message: "You have already reviewed this completed supplier order." });
    return sendError(res, error);
  }
};
