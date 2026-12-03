const orm = require("../database/orm");
const Order = require("../models/Order");
const Cart = require("../models/Cart");
const Product = require("../models/Product");
const Payment = require("../models/Payment");
const Settlement = require("../models/Settlement");
const Delivery = require("../models/Delivery");
const LedgerEntry = require("../models/LedgerEntry");
const VendorWallet = require("../models/VendorWallet");
const payoutController = require("./payout.controller");
const socketService = require("../services/socket.service");
const affiliateAttribution = require("../services/affiliateAttribution.service");
const promotionService = require("../services/promotion.service");

// A cancelled/refunded/returned/failed order can never pay out affiliate
// commission: reverse whatever is still standing (idempotent per order).
const VOIDING_ORDER_STATUSES = ["CANCELLED", "REFUNDED", "RETURNED", "FAILED"];
const VOIDING_PAYMENT_STATUSES = ["REFUNDED", "FAILED"];
async function reverseCommissionIfVoided(order) {
  if (
    !VOIDING_ORDER_STATUSES.includes(order.orderStatus) &&
    !VOIDING_PAYMENT_STATUSES.includes(order.paymentStatus)
  ) {
    return;
  }
  try {
    await affiliateAttribution.reverseOrderCommission({
      orderId: order._id,
      key: `order-void:${order._id}`,
      reason: `Order ${order.orderStatus}/${order.paymentStatus}`,
    });
  } catch (err) {
    console.error(`Affiliate commission reversal failed for order ${order._id}:`, err.message);
  }
}

const checkoutService = require("../services/checkout.service");
const financialService = require("../services/financial.service");
const notifications = require("../services/notification.service");
const disbursementService = require("../services/disbursement.service");
const handover = require("../services/handover.service");
const deliveryService = require("../services/delivery.service");
const orderEvents = require("../services/orderEvents.service");
const cfgDelivery = require("../config/delivery");

const sendError = (res, error, fallback = "Something went wrong. Please try again.") => {
  if (error.statusCode) return res.status(error.statusCode).json({ message: error.message });
  console.error(error);
  return res.status(500).json({ message: fallback });
};

const deliveryFromBody = (body = {}) => ({
  shippingAddress: body.shippingAddress,
  recipient: body.recipient,
  deliveryMethod: body.deliveryMethod,
  shippingMethod: body.shippingMethod,
});

// @desc    Checkout the buyer's server-side cart & create a PENDING order
// @route   POST /api/orders/checkout
// @access  Private (Buyer/User)
exports.createCheckoutOrder = async (req, res) => {
  try {
    const cart = await Cart.findOne({ user: req.user.id });
    if (!cart || cart.items.length === 0) {
      return res.status(400).json({ message: "Your cart is empty." });
    }

    const order = await checkoutService.createOrder({
      userId: req.user.id,
      lines: cart.items.map((item) => ({ productId: String(item.product), variantId: item.variant ? String(item.variant) : null, quantity: item.quantity })),
      delivery: deliveryFromBody(req.body),
      paymentMethod: req.body.paymentMethod,
      visitorId: req.body.visitorId,
      couponCode: req.body.couponCode,
    });

    cart.items = [];
    cart.totalAmount = 0;
    await cart.save();

    socketService.emitOrderCreated(order);
    notifications.orderPlaced(order).catch(() => {});
    return res.status(201).json({ message: "Order placed successfully", order });
  } catch (error) {
    return sendError(res, error, "We could not place your order. Please try again.");
  }
};

// @desc    Direct checkout ("Buy now") with items in the request body
// @route   POST /api/orders/direct-checkout
// @access  Private (Buyer/User)
exports.directCheckout = async (req, res) => {
  try {
    const order = await checkoutService.createOrder({
      userId: req.user.id,
      lines: req.body.items,
      delivery: deliveryFromBody(req.body),
      paymentMethod: req.body.paymentMethod,
      visitorId: req.body.visitorId,
      couponCode: req.body.couponCode,
    });

    socketService.emitOrderCreated(order);
    notifications.orderPlaced(order).catch(() => {});
    return res.status(201).json({ message: "Order placed successfully", order });
  } catch (error) {
    return sendError(res, error, "We could not place your order. Please try again.");
  }
};

// @desc    Get logged-in user's orders
// @route   GET /api/orders/my-orders
// @access  Private (Buyer/User)
exports.getMyOrders = async (req, res) => {
  try {
    const orders = await Order.find({ user: req.user.id }).sort({
      createdAt: -1,
    });
    const events = await orderEvents.eventsForMany(orders.map((o) => o._id));
    const body = [];
    for (const order of orders) {
      const parcels = (await parcelsOf(order._id)).map(buyerParcel);
      const plain = asJson(order);
      if (!buyerCodeVisible(order)) delete plain.deliveryOtp;
      body.push(await withTimeline(plain, order, "buyer", { events: events[String(order._id)] || [], parcels }));
    }
    return res.status(200).json({ orders: body });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

// @desc    Get paid orders awaiting delivery confirmation
// @route   GET /api/orders/deliverable
// @desc    Paid orders waiting for delivery (scoped to the caller)
// @route   GET /api/orders/deliverable
exports.getDeliverable = async (req, res) => {
  try {
    // Paid orders, plus confirmed cash-on-delivery orders (paid at the door).
    const query = {
      $or: [
        { paymentStatus: "PAID" },
        { paymentMethod: "CASH_ON_DELIVERY", paymentStatus: "PENDING", orderStatus: { $ne: "PENDING" } },
      ],
      orderStatus: { $nin: ["PENDING", "DELIVERED", "COMPLETED", "CANCELLED", "REFUNDED", "RETURNED", "FAILED"] },
    };
    // Sellers (vendors and suppliers) see only orders with their own items.
    // (a supplier team member works on the owner's orders, set in req.vendorId).
    if (["vendor", "supplier"].includes(req.user.role)) query["items.vendor"] = req.vendorId || req.user.id;

    const orders = await Order.find(query)
      .select("-deliveryOtp")
      .populate("user", "Fullname phone")
      .populate("items.vendor", "Fullname companyName")
      .sort({ createdAt: -1 });
    return res.status(200).json({ orders });
  } catch (error) {
    return sendError(res, error);
  }
};

// @desc    Get single order details
// @route   GET /api/orders/:id
// @access  Private
exports.getOrderById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!id || id === "undefined" || !orm.isValidObjectId(id)) {
      return res.status(400).json({ message: "A valid order ID is required." });
    }

    const order = await Order.findById(id)
      .populate("user", "Fullname email")
      .populate("items.vendor", "Fullname companyName email");

    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    // Verify ownership or vendor access
    const isBuyer = order.user && order.user._id.toString() === req.user.id.toString();
    const isVendor = order.items && order.items.some(
      (item) => item.vendor && item.vendor._id.toString() === req.user.id.toString(),
    );
    const isAdmin = ["super_admin", "admin"].includes(req.user.role);

    if (!isBuyer && !isVendor && !isAdmin) {
      return res.status(403).json({ message: "Access denied." });
    }

    const events = await orderEvents.eventsFor(order._id);
    if (isBuyer || isAdmin) {
      // How the order was actually paid (gateway + method), e.g. K-Pay SPENN,
      // which the order's own paymentMethod cannot express.
      const paid = await Payment.findOne({ parentOrder: order._id, status: { $in: ["SUCCESS", "REFUNDED"] } }).sort({ createdAt: -1 });
      let body = asJson(order);
      body.paidVia = paid ? { gateway: paid.gateway, method: paid.method } : null;
      if (order.shippingMethod === "PICKUP") body.pickupLocations = await pickupLocationsFor(order);
      const parcels = await parcelsOf(order._id);
      // Admins never see the buyer's delivery code; buyers see it only once it is theirs to give.
      if (isAdmin || !buyerCodeVisible(order)) body = withoutCode(body);
      await withTimeline(body, order, isAdmin ? "admin" : "buyer", { events, parcels: isAdmin ? parcels : parcels.map(buyerParcel) });
      if (isAdmin) body.deliveryNote = await deliveryNoteFor(order);
      body.history = await orderEvents.historyFor(events, isAdmin ? "admin" : "buyer");
      return res.status(200).json({ order: body });
    }

    // A vendor only sees its own lines, and never the buyer's delivery code:
    // the code is the buyer's proof of receipt and must stay with the buyer.
    const vendorView = withoutCode(asJson(order));
    vendorView.items = vendorView.items.filter(
      (item) => item.vendor && String(item.vendor._id || item.vendor) === String(req.user.id),
    );
    const mineIds = [String(req.vendorId || req.user.id), String(req.user.id)];
    await withTimeline(vendorView, order, "vendor", { events, parcels: await parcelsOf(order._id, { forVendors: mineIds }) });
    vendorView.history = await orderEvents.historyFor(events, "vendor");
    vendorView.nextSteps = sellerNextStatuses(order);
    vendorView.deliveryNote = await deliveryNoteFor(order);
    vendorView.canUseIkiguziDelivery = await ikiguziDeliveryOffer(order);
    return res.status(200).json({ order: vendorView });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

// @desc    Get orders containing vendor's products
// @route   GET /api/orders/vendor/orders
// @access  Private (Vendor)
exports.getVendorOrders = async (req, res) => {
  try {
    const vendorId = req.vendorId || req.targetVendorId || req.user.id;
    const vendorIds = [req.user.id.toString()];
    if (vendorId) vendorIds.push(vendorId.toString());

    const orders = await Order.find({ "items.vendor": { $in: [req.user.id, vendorId] } })
      .populate("user", "Fullname email")
      .sort({ createdAt: -1 });

    const eventsBy = await orderEvents.eventsForMany(orders.map((o) => o._id));
    // Filter order items to only include products belonging to this vendor
    const filteredOrders = await Promise.all(orders.map(async (order) => {
      const vendorItems = order.items.filter(
        (item) => item.vendor && vendorIds.includes(item.vendor.toString()),
      );

      return {
        _id: order._id,
        orderNumber: order.orderNumber,
        user: order.user,
        source: order.source || "ONLINE",
        customer: order.customer,
        paidOffline: order.paidOffline,
        paymentMethod: order.paymentMethod,
        shippingAddress: order.shippingAddress,
        recipient: order.recipient,
        paymentStatus: order.paymentStatus,
        orderStatus: order.orderStatus,
        createdAt: order.createdAt,
        updatedAt: order.updatedAt,
        items: vendorItems,
        // Whether this seller already handed its items over (multi-seller orders).
        deliveredVendors: order.deliveredVendors || [],
        shippingBreakdown: (order.shippingBreakdown || []).filter((s) => s.vendor && vendorIds.includes(s.vendor.toString())),
        vendorSubtotal: vendorItems.reduce(
          (sum, item) => sum + item.price * item.quantity - (item.discount || 0),
          0,
        ),
        vendorDiscount: vendorItems.reduce((sum, item) => sum + (item.discount || 0), 0),
        coupon: order.coupon?.code && String(order.coupon.vendor) === String(req.user.id) ? order.coupon : undefined,
        affiliateCode: order.affiliateCode || undefined,
        // Delivery fees for this seller's parcels (paid to the seller, no commission).
        vendorShippingFee: (order.shippingBreakdown || [])
          .filter((s) => s.vendor && vendorIds.includes(s.vendor.toString()))
          .reduce((sum, s) => sum + (s.fee || 0), 0),
        shippingMethod: order.shippingMethod,
        acceptedAt: order.acceptedAt || null,
        preparedAt: order.preparedAt || null,
        packagedAt: order.packagedAt || null,
        ...(await withTimeline({}, order, "vendor", { events: eventsBy[String(order._id)] || [], parcels: await parcelsOf(order._id, { forVendors: vendorIds }) })),
        // What the seller may do next, so the screen never offers a step the server refuses.
        nextSteps: sellerNextStatuses(order),
      };
    }));

    return res.status(200).json({ orders: filteredOrders });
  } catch (error) {
    return sendError(res, error, "We could not load your orders right now. Please refresh in a moment.");
  }
};


// ---------------------------------------------------------------------------
// What each reader may see of an order's delivery side.
//  - The buyer's delivery code is shown to the buyer only once the parcel is on
//    its way (or, for a pickup order, once it is ready). Never to sellers or admins.
//  - Everyone gets the same eight-stage `timeline`.
// ---------------------------------------------------------------------------
const CODE_VISIBLE_STATUSES = ["SHIPPED", "OUT_FOR_DELIVERY"];
function buyerCodeVisible(order) {
  if (["DELIVERED", "COMPLETED", "CANCELLED", "REFUNDED", "RETURNED", "FAILED"].includes(order.orderStatus)) return false;
  if (order.shippingMethod === "PICKUP") return order.orderStatus === "READY_FOR_SHIPMENT";
  return CODE_VISIBLE_STATUSES.includes(order.orderStatus);
}
const withoutCode = (body) => { const out = { ...body }; delete out.deliveryOtp; delete out.deliveryOtpAttempts; return out; };
const asJson = (order) => (typeof order.toJSON === "function" ? order.toJSON() : { ...order });

const Store = require("../models/Store");

/**
 * Why delivery people can't see an order's parcel, for the seller and the admin: the parcel is the
 * seller's own delivery (not an Ikiguzi delivery person's). Null when delivery people can have it.
 */
async function deliveryNoteFor(order) {
  if (["DELIVERED", "COMPLETED", "CANCELLED", "REFUNDED", "RETURNED", "FAILED"].includes(order.orderStatus)) return null;
  if (order.shippingMethod === "PICKUP") return null;
  const own = (order.shippingBreakdown || []).filter((p) => p.method && !["RIDER", "PICKUP"].includes(p.method));
  if (!own.length) return null;
  const reasons = new Set();
  for (const parcel of own) {
    const store = parcel.store ? await Store.findById(parcel.store).select("storeName pickupLat riderDelivery").lean() : null;
    const name = store?.storeName || parcel.storeName || "The store";
    if (!store || store.pickupLat == null) reasons.add(`${name} has no pickup pin on the map (set it under Stores)`);
    else if (!store.riderDelivery) reasons.add(`Ikiguzi delivery is switched off for ${name} (turn it on under Stores)`);
    else if (order.shippingAddress?.lat == null) reasons.add("the buyer's address had no place on the map when it was placed");
    else reasons.add("it was placed as the seller's own delivery (Ikiguzi delivery was off for the store, or the buyer was out of range, at that time)");
  }
  return `Ikiguzi delivery people can't see this order because ${[...reasons].join("; ")}. The seller delivers it and confirms with the buyer's code. How an order is delivered is fixed when it is placed, so store changes apply to new orders.`;
}

/** The parcel summary (no codes) for the people who may see who carries what. */
async function parcelsOf(orderId, { forVendors } = {}) {
  const filter = { order: String(orderId), status: { $ne: "CANCELLED" } };
  if (forVendors) filter.vendor = { $in: forVendors };
  const rows = await Delivery.find(filter).lean();
  const out = [];
  for (const d of rows) out.push(await deliveryService.vendorParcel(d));
  return out.map((p, i) => ({ ...p, vendor: String(rows[i].vendor), deliveredAt: rows[i].deliveredAt || null, settlementStatus: rows[i].settlementStatus || null }));
}

/** The buyer sees who is bringing the parcel, not their phone or plate. */
const buyerParcel = (p) => ({ ...p, rider: p.rider ? { name: p.rider.name, vehicle: p.rider.vehicle } : null });

/** Who delivers the order, from its parcels: Ikiguzi delivery workers, the seller, or the buyer collecting. */
function deliveredByOf(order) {
  const methods = new Set((order.shippingBreakdown || []).map((p) => p.method).filter(Boolean));
  if (order.shippingMethod === "PICKUP" || (methods.size === 1 && methods.has("PICKUP"))) return { mode: "PICKUP", label: "Buyer collects it" };
  if (!methods.size) return { mode: null, label: "" };
  const rider = [...methods].some((m) => m === "RIDER");
  const seller = [...methods].some((m) => m !== "RIDER" && m !== "PICKUP");
  if (rider && seller) return { mode: "MIXED", label: "Ikiguzi delivery worker and the seller" };
  return rider ? { mode: "IKIGUZI", label: "Ikiguzi delivery worker" } : { mode: "SELLER", label: "The seller delivers it" };
}

/** Whether the seller may hand this order to Ikiguzi delivery workers now (the action itself re-checks everything). */
async function ikiguziDeliveryOffer(order) {
  if (order.paymentStatus !== "PAID" || order.shippingMethod === "PICKUP") return false;
  if (["SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "COMPLETED", "CANCELLED", "REFUNDED", "RETURNED", "FAILED"].includes(order.orderStatus)) return false;
  for (const parcel of order.shippingBreakdown || []) {
    if (!parcel.method || ["RIDER", "PICKUP"].includes(parcel.method)) continue;
    const store = parcel.store ? await Store.findById(parcel.store).select("pickupLat riderDelivery").lean() : null;
    if (store && store.pickupLat != null && store.riderDelivery !== false && store.riderDelivery !== 0) return true;
  }
  return false;
}

/** Adds `timeline` (and `deliveries`) to a plain order body. `view` is buyer | vendor | admin. */
async function withTimeline(body, order, view, { events, parcels } = {}) {
  const evs = events || (await orderEvents.eventsFor(order._id));
  const mine = parcels || [];
  const single = mine.length === 1 ? await Delivery.findById(mine[0].id).lean() : null;
  body.timeline = orderEvents.stagesFor(order, { delivery: single, events: evs });
  body.deliveries = mine;
  body.deliveredBy = deliveredByOf(order);
  body.vehicleRequirement = mine[0]?.minVehicle || null;
  return body;
}

// ---------------------------------------------------------------------------
// Seller order flow (enforced server-side; super_admin keeps full control).
// DELIVERED on MVEC-paid orders is confirmed only with the buyer's delivery OTP
// (PATCH /orders/:id/deliver), because it releases escrow. Sellers may close
// orders whose payment they collect themselves (manual cash / offline orders).
// ---------------------------------------------------------------------------
const SELLER_FLOW = {
  PENDING: ["CONFIRMED", "CANCELLED"],
  CONFIRMED: ["PROCESSING", "CANCELLED"],
  PROCESSING: ["READY_FOR_SHIPMENT", "CANCELLED"],
  READY_FOR_SHIPMENT: ["SHIPPED", "CANCELLED"],
  SHIPPED: ["OUT_FOR_DELIVERY"],
  OUT_FOR_DELIVERY: [],
};
const sellerCollectsPayment = (order) =>
  order.source === "MANUAL" && (order.paidOffline || order.paymentMethod === "CASH_ON_DELIVERY");

// Online orders walk one strict path, and only the seller walks it:
//   CONFIRMED → ACCEPTED → PROCESSING (preparing) → PREPARED → PACKAGED → READY_FOR_SHIPMENT.
// Orders made before this path existed (already preparing without an acceptance) and
// orders the seller recorded by hand keep their older, looser steps.
const strictFlow = (order) =>
  order.source !== "MANUAL" && (Boolean(order.acceptedAt) || ["PENDING", "CONFIRMED"].includes(order.orderStatus));

// Where the buyer collects each parcel of a pickup order.
async function pickupLocationsFor(order) {
  const shippingService = require("../services/shipping.service");
  const storeIds = (order.shippingBreakdown || []).map((p) => String(p.store?._id || p.store || "")).filter(Boolean);
  const byStore = await shippingService.pickupLocations(storeIds);
  return Object.values(byStore);
}

function sellerNextStatuses(order) {
  // A pickup order is never shipped: once it is ready, the buyer collects it
  // and gives the seller the delivery code.
  const flow = order.shippingMethod === "PICKUP" ? { ...SELLER_FLOW, READY_FOR_SHIPMENT: ["CANCELLED"] } : { ...SELLER_FLOW };
  let next;
  if (strictFlow(order) && ["PENDING", "CONFIRMED", "PROCESSING"].includes(order.orderStatus)) {
    if (order.orderStatus === "PROCESSING") {
      next = !order.preparedAt ? ["PREPARED", "CANCELLED"] : !order.packagedAt ? ["PACKAGED", "CANCELLED"] : ["READY_FOR_SHIPMENT", "CANCELLED"];
    } else if (order.orderStatus === "CONFIRMED") {
      next = order.acceptedAt ? ["PROCESSING", "CANCELLED"] : ["ACCEPTED", "CANCELLED"];
    } else {
      next = ["CANCELLED"];
    }
  } else {
    next = [...(flow[order.orderStatus] || [])];
  }
  if (sellerCollectsPayment(order)) {
    const deliverFrom = order.shippingMethod === "PICKUP"
      ? ["CONFIRMED", "PROCESSING", "READY_FOR_SHIPMENT"]
      : ["READY_FOR_SHIPMENT", "SHIPPED", "OUT_FOR_DELIVERY"];
    if (deliverFrom.includes(order.orderStatus)) next.push("DELIVERED");
  }
  return [...new Set(next)];
}
exports.sellerNextStatuses = sellerNextStatuses;

// Seller cancellation: restock their items and, for orders paid through Ikiguzi,
// refund the buyer by unwinding the held escrow.
async function cancelBySeller(order, vendorIds, reason) {
  const session = await orm.startSession();
  session.startTransaction();
  try {
    const paidThroughMvec = order.paymentStatus === "PAID" && !order.paidOffline;
    order.orderStatus = "CANCELLED";
    order.cancellationReason = reason || "Cancelled by the seller";
    if (paidThroughMvec || order.paidOffline) order.paymentStatus = "REFUNDED";
    await order.save({ session });

    for (const item of order.items || []) {
      if (!item.product || !item.vendor || !vendorIds.includes(item.vendor.toString())) continue;
      const product = await Product.findOneAndUpdate(
        { _id: item.product },
        { $inc: { stockQuantity: Number(item.quantity) || 0 } },
        { new: true, session },
      );
      if (product && product.status === "OUT_OF_STOCK" && product.stockQuantity > 0) {
        await Product.updateOne({ _id: product._id }, { $set: { status: "ACTIVE" } }, { session });
      }
    }

    if (paidThroughMvec) {
      await Payment.updateMany({ parentOrder: order._id, status: "SUCCESS" }, { $set: { status: "REFUNDED" } }, { session });
      const held = await Settlement.find({ order: order._id, status: { $in: ["HELD", "ADMIN_HOLD"] } }).session(session);
      for (const settlement of held) {
        settlement.status = "REFUNDED";
        await settlement.save({ session });
        await VendorWallet.updateOne(
          { vendor: settlement.vendor },
          { $inc: { pendingBalance: -Number(settlement.netAmount || 0) } },
          { session },
        );
      }
      // Wallets never go negative.
      await VendorWallet.updateMany({ pendingBalance: { $lt: 0 } }, { $set: { pendingBalance: 0 } }, { session });
    }

    await session.commitTransaction();
    await promotionService.release(order);
    session.endSession();
    return { refunded: paidThroughMvec };
  } catch (error) {
    await session.abortTransaction();
    session.endSession();
    throw error;
  }
}

// @desc    Update vendor-specific order status / item status
// @route   PATCH /api/orders/vendor/:id/status
// @access  Private (Vendor)
// Fulfilment steps a seller (or admin) may move a PAID order through.
// DELIVERED is only reachable through delivery confirmation with the buyer's
// code, and payment status only through the payment provider.
const FULFILMENT_FLOW = ["CONFIRMED", "PROCESSING", "READY_FOR_SHIPMENT", "SHIPPED", "OUT_FOR_DELIVERY"];
const DELIVERY_OTP_MAX_ATTEMPTS = 5;
const SELLER_STEPS = ["ACCEPTED", "PROCESSING", "PREPARED", "PACKAGED", "READY_FOR_SHIPMENT", "SHIPPED", "OUT_FOR_DELIVERY"];

/**
 * One seller step. Only the seller (never an admin) calls this. A multi-seller
 * order shares its order-level stages, so a second seller repeating a step the first
 * already took still gets its own parcels started or made ready.
 */
async function advanceFulfilment({ order, status, actor, sellerIds = handover.vendorsOf(order), minVehicle }) {
  let next = String(status || "").toUpperCase();
  if (next === "CONFIRMED") next = "ACCEPTED";
  const riderParcels = sellerIds.filter((id) => deliveryService.isRiderParcel(order, id));
  const shared = handover.vendorsOf(order).length > 1;
  if (!SELLER_STEPS.includes(next)) {
    throw checkoutService.httpError(400, "Choose one of: accepted, processing, prepared, packaged, ready for shipment, shipped, out for delivery. Delivery is confirmed with the buyer's code.");
  }
  if (["SHIPPED", "OUT_FOR_DELIVERY"].includes(next) && riderParcels.length && riderParcels.length === sellerIds.length) {
    throw checkoutService.httpError(400, "An Ikiguzi delivery person collects this parcel. The order moves on when you enter their pickup code.");
  }
  let vehicle;
  if (minVehicle !== undefined && minVehicle !== null && minVehicle !== "") {
    vehicle = cfgDelivery.readVehicle(minVehicle);
    if (!vehicle) throw checkoutService.httpError(400, "Choose the smallest vehicle this order needs: bicycle, motorcycle or car.");
  }
  // Paid orders, and cash-on-delivery orders recorded by the seller (the
  // customer pays when the parcel arrives).
  const isCashOnDelivery = order.paymentMethod === "CASH_ON_DELIVERY" && order.paymentStatus === "PENDING";
  if (order.paymentStatus !== "PAID" && !isCashOnDelivery) {
    throw checkoutService.httpError(400, order.paymentStatus === "DISPUTED"
      ? "This order is under dispute review. Wait for Ikiguzi's decision before moving it."
      : "This order isn't paid yet, so it can't be prepared or shipped.");
  }
  if (order.shippingMethod === "PICKUP" && ["SHIPPED", "OUT_FOR_DELIVERY"].includes(next)) {
    throw checkoutService.httpError(400, "The buyer collects this order, so it isn't shipped. Mark it ready, then enter the buyer's code when they collect it.");
  }
  const idx = (st) => FULFILMENT_FLOW.indexOf(st === "PENDING" ? "CONFIRMED" : st);
  const current = idx(order.orderStatus);
  if (current === -1) {
    throw checkoutService.httpError(400, `This order is ${String(order.orderStatus).toLowerCase()} and can no longer change.`);
  }
  const strict = strictFlow(order);
  const bad = (msg) => checkoutService.httpError(400, msg);
  const already = (what) => bad(`This order is already ${what}. Choose the next step.`);
  const now = new Date();
  const from = order.orderStatus;
  let event = null;       // what the history records
  let progress = null;    // what the buyer is told (orderProgress)
  let statusMessage = false; // the older, fuller status message (ready / shipped / out for delivery)
  let startRiders = false;
  let readyRiders = false;

  if (next === "ACCEPTED") {
    if (order.acceptedAt || current > idx("CONFIRMED")) {
      if (!(shared && riderParcels.length)) throw already(order.acceptedAt ? "accepted" : String(order.orderStatus).toLowerCase().replace(/_/g, " "));
    } else {
      // Accepting is claimed in the database, so two requests at once (a double tap, a retry) can't both do it.
      const claimed = await Order.updateOne({ _id: order._id, acceptedAt: null }, { $set: { acceptedAt: now, orderStatus: "CONFIRMED" } });
      if (!claimed.modifiedCount) throw already("accepted");
      order.acceptedAt = now;
      order.orderStatus = "CONFIRMED";
      event = "ACCEPTED"; progress = "ACCEPTED";
    }
    // The delivery opportunity is open to every eligible delivery person from this moment.
    startRiders = true;
  } else if (next === "PROCESSING") {
    if (strict && !order.acceptedAt) throw bad("Accept the order first, then start preparing it.");
    if (current >= idx("PROCESSING")) {
      if (!(shared && riderParcels.length)) throw already(String(order.orderStatus).toLowerCase().replace(/_/g, " "));
    } else {
      order.orderStatus = "PROCESSING";
      event = "PREPARING"; progress = "PREPARING";
    }
    startRiders = true;
  } else if (next === "PREPARED") {
    if (current < idx("PROCESSING")) throw bad("Start preparing the order first.");
    if (current > idx("PROCESSING") && strict) throw already("packaged and ready");
    if (order.preparedAt) { if (!shared) throw already("prepared"); } else { order.preparedAt = now; event = "PREPARED"; progress = "PREPARED"; }
  } else if (next === "PACKAGED") {
    if (current < idx("PROCESSING")) throw bad("Start preparing the order first.");
    if (strict && !order.preparedAt) throw bad("Mark the products prepared before packaging them.");
    if (order.packagedAt) { if (!shared) throw already("packaged"); } else { order.packagedAt = now; event = "PACKAGED"; progress = "PACKAGED"; }
  } else if (next === "READY_FOR_SHIPMENT") {
    if (strict && !order.packagedAt) throw bad("Mark the products prepared and packaged before marking the order ready.");
    if (current >= idx("READY_FOR_SHIPMENT")) {
      if (!(shared && riderParcels.length)) throw already(String(order.orderStatus).toLowerCase().replace(/_/g, " "));
    } else {
      order.orderStatus = "READY_FOR_SHIPMENT";
      event = "READY_FOR_PICKUP"; statusMessage = true;
    }
    readyRiders = true;
  } else {
    // SHIPPED / OUT_FOR_DELIVERY: the seller's own delivery (a rider's parcels move with the rider).
    if (strict && current < idx("READY_FOR_SHIPMENT")) throw bad("Mark the order ready first.");
    if (idx(next) <= current) throw already(String(order.orderStatus).toLowerCase().replace(/_/g, " "));
    order.orderStatus = next;
    if (!order.shippedAt) order.shippedAt = now;
    statusMessage = true;
    if (next === "OUT_FOR_DELIVERY") event = "ON_THE_WAY";
  }

  if (event) {
    await order.save();
    await orderEvents.log({ order, event, from, to: order.orderStatus, actor, role: actor?.role });
    socketService.emitOrderStatusUpdate(order);
  }
  if (statusMessage) notifications.orderStatusChanged(order, actor).catch(() => {});
  else if (progress) notifications.orderProgress(order, progress).catch(() => {});
  // Riders are offered a parcel from the moment its seller accepts it, so one can head over while it is prepared.
  if (riderParcels.length) {
    if (startRiders) await deliveryService.sellerStarted(order, riderParcels, { minVehicle: vehicle });
    else if (readyRiders) await deliveryService.createForOrder(order, riderParcels, { minVehicle: vehicle });
    else await deliveryService.sellerStepped(order, riderParcels, next).catch(() => {});
    if (vehicle) await deliveryService.setMinVehicle({ actor, vendorIds: riderParcels, orderId: order._id, vehicle }).catch(() => {});
  }
  return order;
}
exports.advanceFulfilment = advanceFulfilment;

// @desc    Seller moves its order forward (processing → shipped → out for delivery)
// @route   PATCH /api/orders/vendor/status   { orderId, status }
// @access  Private (Vendor, vendor staff with canManageOrders, Super Admin)
// @desc    The seller delivers a parcel no Ikiguzi rider has taken yet
// @route   POST /api/orders/vendor/:id/self-deliver
// @access  Private (Vendor, vendor staff with canManageOrders, Supplier)
exports.sellerDeliversItself = async (req, res) => {
  try {
    if (!orm.isValidObjectId(req.params.id)) return res.status(400).json({ message: "A valid order ID is required." });
    const vendorIds = [String(req.user.id)];
    if (req.vendorId || req.targetVendorId) vendorIds.push(String(req.vendorId || req.targetVendorId));
    const { order } = await deliveryService.sellerDelivers(vendorIds, req.params.id);
    return res.status(200).json({ message: "You're delivering this parcel. Confirm it with the buyer's code when you hand it over.", order });
  } catch (error) {
    return sendError(res, error);
  }
};

// The seller's id(s): themselves, plus the owner they work for (supplier team).
const sellerIdsOf = (req) => {
  const ids = [String(req.user.id)];
  if (req.vendorId || req.targetVendorId) ids.push(String(req.vendorId || req.targetVendorId));
  return ids;
};

async function sellerStep(req, res, orderId, status) {
  if (!orm.isValidObjectId(orderId)) return res.status(400).json({ message: "A valid order ID is required." });
  const order = await Order.findById(orderId);
  if (!order) return res.status(404).json({ message: "Order not found." });
  const vendorIds = sellerIdsOf(req);
  // Admins are observers: they have no ordinary step to take, only the audited intervention.
  if (!["vendor", "supplier"].includes(req.user.role) || !order.items.some((item) => item.vendor && vendorIds.includes(String(item.vendor)))) {
    return res.status(403).json({ message: "Only the seller of these items can move this order forward." });
  }
  if (String(status || "").toUpperCase() === "CANCELLED") {
    const sellerId = req.user.role === "supplier" ? req.vendorId : undefined;
    const result = await cancelOrder({ orderId: order._id, actor: req.user, sellerId });
    return res.status(200).json({ message: "Order cancelled and the buyer refunded.", order: result.order });
  }
  const sellerIds = handover.vendorsOf(order).filter((v) => vendorIds.includes(v));
  await advanceFulfilment({ order, status, actor: req.user, sellerIds, minVehicle: req.body.minVehicle ?? req.body.vehicle });
  return res.status(200).json({ message: "Order updated successfully", order, nextSteps: sellerNextStatuses(order) });
}

exports.updateVendorOrderStatus = async (req, res) => {
  try {
    const { orderId, status, paymentStatus } = req.body;
    if (paymentStatus !== undefined) {
      return res.status(400).json({ message: "Payment status is set by the payment provider and cannot be changed here." });
    }
    return await sellerStep(req, res, orderId, status);
  } catch (error) {
    return sendError(res, error);
  }
};

// @desc    Update Order Status (e.g., PENDING -> PROCESSING -> SHIPPED -> DELIVERED)
// @route   PATCH /api/orders/:id/status
// @access  Private (the seller of the items)
// Same rules as the vendor route, by id. Admins have no ordinary step here.
exports.updateOrderStatus = async (req, res) => {
  try {
    return await sellerStep(req, res, req.params.id, req.body.status);
  } catch (error) {
    return sendError(res, error);
  }
};

// @desc    The seller enters the pickup code the delivery person shows: that alone confirms collection
// @route   POST /api/orders/vendor/:id/verify-pickup   { code }
// @access  Private (Vendor, Supplier)
exports.verifyPickupCode = async (req, res) => {
  try {
    if (!orm.isValidObjectId(req.params.id)) return res.status(400).json({ message: "A valid order ID is required." });
    const result = await deliveryService.verifyPickup({ actor: req.user, vendorIds: sellerIdsOf(req), orderId: req.params.id, code: req.body?.code });
    return res.status(200).json(result);
  } catch (error) {
    return sendError(res, error);
  }
};

// @desc    The seller hands an order it was going to deliver itself to Ikiguzi delivery workers
// @route   POST /api/orders/vendor/:id/ikiguzi-delivery
// @access  Private (Vendor, Supplier). Never automatic, never by an admin.
exports.useIkiguziDelivery = async (req, res) => {
  try {
    if (!orm.isValidObjectId(req.params.id)) return res.status(400).json({ message: "A valid order ID is required." });
    const result = await deliveryService.useIkiguziDelivery({ actor: req.user, vendorIds: sellerIdsOf(req), orderId: req.params.id, minVehicle: req.body?.minVehicle });
    return res.status(200).json({ message: result.message });
  } catch (error) {
    return sendError(res, error);
  }
};

// @desc    The seller changes the smallest vehicle an order needs (before collection)
// @route   PATCH /api/orders/vendor/:id/vehicle   { vehicle }
// @access  Private (Vendor, Supplier)
exports.setVehicleRequirement = async (req, res) => {
  try {
    if (!orm.isValidObjectId(req.params.id)) return res.status(400).json({ message: "A valid order ID is required." });
    const result = await deliveryService.setMinVehicle({ actor: req.user, vendorIds: sellerIdsOf(req), orderId: req.params.id, vehicle: req.body?.vehicle ?? req.body?.minVehicle });
    return res.status(200).json(result);
  } catch (error) {
    return sendError(res, error);
  }
};

// @desc    Confirm Order Delivery & Release Escrow Funds
// @route   PATCH /api/orders/:id/deliver
// @access  Private (Admin / Delivery Agent)
// @desc    Confirm delivery with the buyer's 6-digit code and release escrow
// @route   PATCH /api/orders/:id/deliver   { deliveryOtp }
// @access  Private (Super Admin, or a seller for its own items; riders confirm on /api/rider)
// A vendor's confirmation releases only that vendor's money; the order is
// DELIVERED once every vendor in it has handed over (or an admin
// confirms the whole order).
exports.confirmOrderDelivery = async (req, res) => {
  const { id } = req.params;
  if (!id || !orm.isValidObjectId(id)) {
    return res.status(400).json({ message: "A valid order ID is required." });
  }
  const code = String(req.body.deliveryOtp || "").trim();

  const session = await orm.startSession();
  session.startTransaction();
  try {
    const order = await Order.findById(id).session(session);
    if (!order) {
      await session.abortTransaction();
      return res.status(404).json({ message: "Order not found." });
    }

    const role = req.user.role;
    const orderVendors = [...new Set(order.items.filter((i) => i.vendor).map((i) => String(i.vendor)))];
    // Only the seller hands over, and only parcels the seller delivers itself (or the buyer collects):
    // a delivery person confirms their own parcels with the buyer's code, and an admin never does
    // this; Ikiguzi's own step is the audited intervention.
    // A supplier team member confirms for the supplier owner (req.vendorId).
    const sellerRole = role === "vendor" || role === "supplier";
    const sellerId = String((role === "supplier" && req.vendorId) || req.user.id);
    if (!sellerRole) {
      await session.abortTransaction();
      return res.status(403).json({ message: "Only the seller or the delivery person confirms delivery with the buyer's code." });
    }
    if (!orderVendors.includes(sellerId)) {
      await session.abortTransaction();
      return res.status(403).json({ message: "You do not sell items in this order." });
    }
    if (deliveryService.isRiderParcel(order, sellerId)) {
      await session.abortTransaction();
      return res.status(409).json({ message: "An Ikiguzi delivery person delivers this parcel and confirms it with the buyer's code. To collect it, enter the delivery person's pickup code instead." });
    }

    if (["DELIVERED", "COMPLETED"].includes(order.orderStatus)) {
      await session.abortTransaction();
      return res.status(400).json({ message: "This order is already delivered." });
    }
    if (["CANCELLED", "REFUNDED", "RETURNED", "FAILED"].includes(order.orderStatus)) {
      await session.abortTransaction();
      return res.status(400).json({ message: `A ${order.orderStatus.toLowerCase()} order cannot be delivered.` });
    }
    // Cash on delivery: the seller collected the money at the door, so the
    // code also confirms payment. Nothing went through Ikiguzi escrow.
    const cashOnDelivery = order.paymentMethod === "CASH_ON_DELIVERY" && order.paymentStatus === "PENDING" && order.orderStatus !== "PENDING";
    // Only paid orders can be delivered. This also keeps a DISPUTED order's
    // escrow frozen until an admin resolves the dispute.
    if (order.paymentStatus !== "PAID" && !cashOnDelivery) {
      await session.abortTransaction();
      return res.status(400).json({
        message: order.paymentStatus === "DISPUTED"
          ? "This order is under dispute review and cannot be delivered yet."
          : "Only paid orders can be marked as delivered.",
      });
    }

    if ((order.deliveryOtpAttempts || 0) >= DELIVERY_OTP_MAX_ATTEMPTS) {
      await session.abortTransaction();
      return res.status(423).json({ message: "Too many wrong codes. Ikiguzi support must confirm this delivery." });
    }
    if (!order.deliveryOtp || code !== order.deliveryOtp) {
      await session.abortTransaction();
      await Order.updateOne({ _id: order._id }, { $inc: { deliveryOtpAttempts: 1 } });
      const left = DELIVERY_OTP_MAX_ATTEMPTS - (order.deliveryOtpAttempts || 0) - 1;
      return res.status(400).json({ message: left > 0 ? `Wrong delivery code. ${left} attempt${left === 1 ? "" : "s"} left.` : "Wrong delivery code. This delivery is now locked for Ikiguzi support." });
    }

    const releaseFor = [sellerId];
    const { complete } = await handover.handOver({ order, vendorIds: releaseFor, session });

    await session.commitTransaction();
    socketService.emitOrderStatusUpdate(order);
    await orderEvents.log({ order, event: "DELIVERY_VERIFIED", from: order.orderStatus === "DELIVERED" ? "OUT_FOR_DELIVERY" : undefined, to: complete ? "DELIVERED" : undefined, actor: req.user, role, reference: "seller-handover" });
    notifications.orderDelivered(order, { complete, vendorIds: releaseFor }).catch(() => {});

    return res.status(200).json({
      message: complete
        ? "Delivery confirmed. The seller's payment has been released."
        : "Your items are confirmed delivered and your payment is released. The order completes when the other sellers deliver.",
      order: (() => { const o = order.toJSON(); delete o.deliveryOtp; return o; })(),
    });
  } catch (error) {
    if (session.inTransaction()) await session.abortTransaction();
    return sendError(res, error, "We could not confirm this delivery. Please try again.");
  } finally {
    session.endSession();
  }
};

// @desc    Get all orders across marketplace (Admin)
// @route   GET /api/orders
// @access  Private (Super Admin / Admin)
exports.getAllOrders = async (req, res) => {
  try {
    const orders = await Order.find()
      .populate("user", "Fullname email phone")
      .populate("items.vendor", "Fullname companyName email phone")
      .sort({ createdAt: -1 });
    const eventsBy = await orderEvents.eventsForMany(orders.map((o) => o._id));
    const parcels = await Delivery.find({ order: { $in: orders.map((o) => String(o._id)) }, status: { $ne: "CANCELLED" } }).lean();
    const byOrder = {};
    for (const d of parcels) (byOrder[String(d.order)] ||= []).push(d);
    const body = [];
    for (const order of orders) {
      const mine = [];
      for (const d of byOrder[String(order._id)] || []) mine.push({ ...(await deliveryService.vendorParcel(d)), vendor: String(d.vendor), deliveredAt: d.deliveredAt || null, settlementStatus: d.settlementStatus || null });
      // The admin watches; the buyer's delivery code is never part of it.
      body.push(await withTimeline(withoutCode(asJson(order)), order, "admin", { events: eventsBy[String(order._id)] || [], parcels: mine }));
    }
    return res.status(200).json({ orders: body });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

/*
 * Buyer-initiated cancellation.
 *  - An unpaid order can be cancelled at any time before payment.
 *  - A paid order can be cancelled within 30 minutes of payment, before the
 *    seller starts shipping. Held escrow is reversed and a refund is recorded.
 * Stock is always returned.
 */
// @route   POST /api/orders/:id/cancel
// @access  Private (Buyer / Super Admin)
const BUYER_CANCEL_WINDOW_MS = 30 * 60 * 1000;
const BUYER_CANCELLABLE = ["PENDING", "CONFIRMED", "PROCESSING"];
const SELLER_CANCELLABLE = ["PENDING", "CONFIRMED", "PROCESSING", "READY_FOR_SHIPMENT"];

/**
 * Cancel an order and undo everything it set in motion: held escrow, payment
 * records, stock, affiliate commission. A paid order's money is sent back to
 * the number that paid. Used by buyers (30 minutes after paying), sellers who
 * cannot fulfil (before shipping) and admins.
 * @returns {{ order, isPaid, refundSent }}
 */
async function cancelOrder({ orderId, actor, reason, sellerId: actingFor }) {
  const session = await orm.startSession();
  session.startTransaction();
  let order;
  let isPaid = false;
  let paidOutsideMvec = false;
  let paidWith = null;
  try {
    order = await Order.findById(orderId).session(session);
    if (!order) throw checkoutService.httpError(404, "Order not found.");

    const role = actor.role;
    const isBuyer = String(order.user) === String(actor.id);
    // The seller the actor works for: themselves, or their supplier owner.
    const sellerId = String(actingFor || actor.id);
    const sellerOwnsAll = order.items.length > 0 && order.items.every((i) => i.vendor && String(i.vendor) === sellerId);
    if (role === "super_admin") {
      // admins may cancel anything not yet shipped
    } else if (isBuyer) {
      if (!BUYER_CANCELLABLE.includes(order.orderStatus)) {
        throw checkoutService.httpError(400, "This order is already being delivered or closed and cannot be cancelled.");
      }
    } else if ((role === "vendor" || role === "supplier") && order.items.some((i) => String(i.vendor) === sellerId)) {
      if (!sellerOwnsAll) throw checkoutService.httpError(400, "This order includes other sellers' items. Ask Ikiguzi support to cancel it.");
    } else {
      throw checkoutService.httpError(403, "Access denied.");
    }
    if (!isBuyer && !SELLER_CANCELLABLE.includes(order.orderStatus)) {
      throw checkoutService.httpError(400, "Orders can only be cancelled before they ship.");
    }
    if (!["PENDING", "PAID"].includes(order.paymentStatus)) {
      throw checkoutService.httpError(400, "This order is under review and cannot be cancelled right now.");
    }

    isPaid = order.paymentStatus === "PAID";
    // Paid to the seller outside Ikiguzi: Ikiguzi holds nothing and refunds nothing.
    paidOutsideMvec = isPaid && Boolean(order.paidOffline);
    if (paidOutsideMvec) {
      if (isBuyer && role !== "super_admin") {
        throw checkoutService.httpError(400, "You paid the seller directly for this order. Contact the seller to cancel and get your money back.");
      }
      order.paymentStatus = "REFUNDED";
    } else if (isPaid) {
      if (isBuyer && role !== "super_admin") {
        const paidAt = new Date(order.paidAt || order.updatedAt || order.createdAt).getTime();
        if (!Number.isFinite(paidAt) || Date.now() - paidAt >= BUYER_CANCEL_WINDOW_MS) {
          throw checkoutService.httpError(400, "The 30-minute cancellation period has ended. Use Report a problem instead.");
        }
      }
      await financialService.refundHeldEscrowForOrder({ orderId: order._id, session });
      paidWith = await Payment.findOne({ parentOrder: order._id, status: "SUCCESS" }).sort({ paidAt: -1, createdAt: -1 }).session(session);
      await Payment.updateMany({ parentOrder: order._id, status: "SUCCESS" }, { status: "REFUNDED" }, { session });
      order.paymentStatus = "REFUNDED";
    } else {
      await Payment.updateMany({ parentOrder: order._id, status: "PENDING" }, { status: "CANCELLED" }, { session });
    }
    order.cancellationReason = reason || (isBuyer
      ? (isPaid ? "Buyer cancelled within 30 minutes of payment" : "Buyer cancelled before payment")
      : role === "vendor" || role === "supplier" ? "Seller could not fulfil the order" : "Cancelled by Ikiguzi");
    order.orderStatus = "CANCELLED";
    await order.save({ session });
    await session.commitTransaction();
    // Give back the coupon use this order held, and withdraw its parcels from riders.
    await promotionService.release(order);
    await deliveryService.cancelForOrder(order._id);
  } catch (error) {
    if (session.inTransaction()) await session.abortTransaction();
    throw error;
  } finally {
    session.endSession();
  }

  // The cancellation is committed; the follow-ups below are logged on failure
  // instead of being reported as a failed cancel.
  try {
    await affiliateAttribution.reverseOrderCommission({
      orderId: order._id,
      key: `order-cancel:${order._id}`,
      reason: isPaid ? "Order cancelled and refunded" : "Order cancelled before payment",
    });
  } catch (err) {
    console.error(`Affiliate commission reversal failed for order ${order._id}:`, err.message);
  }
  await checkoutService.restoreStock(
    (order.items || []).filter((item) => item.product).map((item) => ({ product: item.product, variant: item.variant, deal: item.deal, quantity: item.quantity })),
  );
  socketService.emitOrderStatusUpdate(order);
  // The history says who ended it: the buyer, the seller (a rejection if it hadn't accepted yet), or Ikiguzi.
  const byBuyer = String(order.user) === String(actor.id);
  await orderEvents.log({
    order, event: !byBuyer && !order.acceptedAt && ["vendor", "supplier"].includes(actor.role) ? "ORDER_REJECTED" : "ORDER_CANCELLED",
    to: "CANCELLED", actor, role: actor.role, reason: order.cancellationReason,
  });

  let refundSent = false;
  if (isPaid && !paidOutsideMvec) {
    const refund = await disbursementService.refundPayment({
      order, payment: paidWith, amount: order.totalAmount, idempotencyKey: `refund:${order._id}`,
    }).catch((err) => { console.error("Refund queue failed:", err.message); return null; });
    refundSent = refund?.status === "SUCCESS";
  }
  await notifications.orderCancelled(order, {
    refunded: isPaid && !paidOutsideMvec,
    reason: String(order.user) === String(actor.id) ? undefined : `${order.cancellationReason}.${isPaid ? ` Your full refund is on its way to your ${paidWith?.method === "CARD" ? "card" : "mobile money"}.` : ""}`,
  }).catch(() => {});
  return { order, isPaid: isPaid && !paidOutsideMvec, refundSent, refundTo: paidWith?.method === "CARD" ? "card" : "mobile money number" };
}

// @desc    Cancel an order (buyer, the seller before shipping, or an admin)
// @route   POST /api/orders/:id/cancel   { reason? }
// @access  Private
exports.cancelOrderByBuyer = async (req, res) => {
  try {
    if (!orm.isValidObjectId(req.params.id)) {
      return res.status(400).json({ message: "A valid order ID is required." });
    }
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim().slice(0, 200) : undefined;
    const { order, isPaid, refundSent, refundTo } = await cancelOrder({ orderId: req.params.id, actor: req.user, reason });
    return res.status(200).json({
      message: isPaid
        ? refundSent
          ? `Order cancelled. The refund was sent to the buyer's ${refundTo}.`
          : `Order cancelled. The refund is being sent to the buyer's ${refundTo}.`
        : "Order cancelled.",
      order,
    });
  } catch (error) {
    return sendError(res, error, "We could not cancel this order. Please try again.");
  }
};

// ---------------------------------------------------------------------------
// Automatic release: if the buyer neither confirms delivery nor reports a
// problem within the admin-set number of days after the parcel left the
// seller, the order is treated as delivered and everyone is paid, exactly as
// if the buyer had given the code. A reported problem freezes the money
// (payment status DISPUTED), so disputed orders are never released here.
// Pickup orders are excluded: the buyer still has to collect them.
// ---------------------------------------------------------------------------
exports.autoReleaseDueDeliveries = async (now = new Date()) => {
  const ops = await require("../services/platformSettings.service").get();
  const days = Number(ops.autoReleaseDays) || 0;
  if (!(days > 0)) return { released: 0 };
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const candidates = await Order.find({
    paymentStatus: "PAID",
    orderStatus: { $in: ["SHIPPED", "OUT_FOR_DELIVERY"] },
    shippingMethod: { $ne: "PICKUP" },
  }).select("_id shippedAt updatedAt");
  const due = candidates.filter((o) => new Date(o.shippedAt || o.updatedAt) <= cutoff);
  let released = 0;
  for (const { _id } of due) {
    const session = await orm.startSession();
    session.startTransaction();
    try {
      const order = await Order.findById(_id).session(session);
      // Re-check inside the transaction: the buyer may have just confirmed or reported a problem.
      if (!order || order.paymentStatus !== "PAID" || !["SHIPPED", "OUT_FOR_DELIVERY"].includes(order.orderStatus)) {
        await session.abortTransaction();
        continue;
      }
      const vendors = [...new Set(order.items.filter((i) => i.vendor).map((i) => String(i.vendor)))];
      for (const vendorId of vendors) await handover.releaseVendorEscrow(order._id, vendorId, session);
      order.deliveredVendors = vendors;
      order.orderStatus = "DELIVERED";
      order.isDelivered = true;
      order.deliveredAt = new Date();
      order.adminNotes = `${order.adminNotes || ""} | Delivered automatically: no confirmation or problem reported within ${days} day(s) of shipping.`.slice(0, 2000);
      await order.save({ session });
      await financialService.approveAffiliateCommissionsForOrder({ orderId: order._id, session });
      await session.commitTransaction();
      released += 1;
      socketService.emitOrderStatusUpdate(order);
      notifications.orderDelivered(order, { complete: true, vendorIds: vendors, automatic: true }).catch(() => {});
    } catch (error) {
      if (session.inTransaction()) await session.abortTransaction();
      console.error(`[Auto release] Order ${_id} not released:`, error.message);
    } finally {
      session.endSession();
    }
  }
  return { released };
};
