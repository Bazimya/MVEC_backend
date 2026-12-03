// The order's story, in one place.
//
//  - `record()` appends to `order_events`: who did what, when, from which status
//    to which. Rows are never edited or deleted by the app.
//  - `stagesFor()` turns an order (and, for a rider, their own parcel) into the
//    ONE eight-stage timeline every screen shows. A stage is `completed` only
//    when it happened (or can be established from the order's own status);
//    nothing is invented for old orders.
const OrderEvent = require("../models/OrderEvent");
const User = require("../models/User");

const idOf = (v) => String(v?._id || v?.id || v || "");

/** The eight stages, in order. `event` is the OrderEvent whose time a stage shows. */
const STAGES = [
  { key: "PAID", label: "Paid · order confirmed", event: "ORDER_PAID" },
  { key: "ACCEPTED", label: "Accepted by vendor", event: "ACCEPTED" },
  { key: "PREPARING", label: "Preparing", event: "PREPARING" },
  { key: "PACKAGED", label: "Prepared and packaged", event: "PACKAGED" },
  { key: "READY", label: "Ready for pickup", event: "READY_FOR_PICKUP" },
  { key: "COLLECTED", label: "Collected · pickup code verified", event: "PICKUP_VERIFIED" },
  { key: "ON_THE_WAY", label: "On the way", event: "ON_THE_WAY" },
  { key: "DELIVERED", label: "Delivered · buyer code verified", event: "DELIVERY_VERIFIED" },
];

const EVENT_LABEL = {
  ORDER_PAID: "Paid",
  ACCEPTED: "Accepted by the vendor",
  ORDER_REJECTED: "Rejected by the vendor",
  PREPARING: "Preparing started",
  PREPARED: "Marked prepared",
  PACKAGED: "Marked packaged",
  READY_FOR_PICKUP: "Marked ready for pickup",
  RIDER_ASSIGNED: "Delivery person claimed it",
  ASSIGNMENT_RELEASED: "Delivery person gave it back",
  VEHICLE_CHANGED: "Vehicle requirement changed",
  DELIVERY_METHOD_CHANGED: "Who delivers it changed",
  PICKUP_VERIFIED: "Pickup code verified: collected",
  PICKUP_FAILED: "Wrong pickup code",
  ON_THE_WAY: "On the way to the buyer",
  DELIVERY_VERIFIED: "Buyer code verified: delivered",
  DELIVERY_FAILED: "Wrong delivery code",
  SETTLEMENT_COMPLETED: "Money settled",
  SETTLEMENT_FAILED: "Settlement failed (will be retried)",
  ADMIN_INTERVENTION: "Ikiguzi stepped in",
  ORDER_CANCELLED: "Cancelled",
  SELLER_DELIVERS: "The seller delivers it",
};

// Each reader sees only the events that concern them.
const BUYER_EVENTS = new Set(["ORDER_PAID", "ACCEPTED", "PREPARING", "PACKAGED", "READY_FOR_PICKUP", "RIDER_ASSIGNED", "PICKUP_VERIFIED", "ON_THE_WAY", "DELIVERY_VERIFIED", "ORDER_CANCELLED", "ORDER_REJECTED", "SELLER_DELIVERS"]);
const VENDOR_EVENTS = new Set([...BUYER_EVENTS, "PREPARED", "ASSIGNMENT_RELEASED", "VEHICLE_CHANGED", "DELIVERY_METHOD_CHANGED", "PICKUP_FAILED", "SETTLEMENT_COMPLETED", "ADMIN_INTERVENTION"]);
const RIDER_EVENTS = new Set(["RIDER_ASSIGNED", "ASSIGNMENT_RELEASED", "READY_FOR_PICKUP", "PICKUP_VERIFIED", "ON_THE_WAY", "DELIVERY_VERIFIED", "DELIVERY_FAILED", "VEHICLE_CHANGED", "SETTLEMENT_COMPLETED", "ADMIN_INTERVENTION"]);

/**
 * Appends an event. `from`/`to` are statuses (order or delivery). Throws if it
 * can't be saved: use `log()` where a failure must not break the action.
 */
async function record({ order, delivery, event, from, to, actor, role, reason, reference, meta }) {
  return OrderEvent.create({
    order: idOf(order),
    delivery: delivery ? idOf(delivery) : undefined,
    event,
    fromStatus: from || undefined,
    toStatus: to || undefined,
    actor: actor ? idOf(actor) : undefined,
    actorRole: role || (actor && typeof actor === "object" ? actor.role : undefined) || (actor ? undefined : "system"),
    reason: reason ? String(reason).slice(0, 500) : undefined,
    reference: reference ? String(reference).slice(0, 80) : undefined,
    meta: meta || {},
  });
}

/** Like `record`, but a failure is logged and never breaks what triggered it. */
const log = (entry) => record(entry).catch((err) => console.error(`[OrderEvent] ${entry.event} not saved:`, err.message));

const ORDER_RANK = { PENDING: 0, CONFIRMED: 1, PROCESSING: 2, READY_FOR_SHIPMENT: 3, SHIPPED: 4, OUT_FOR_DELIVERY: 5, DELIVERED: 6, COMPLETED: 6 };

/**
 * The eight stages of an order: [{ key, label, state: completed|current|upcoming, at }].
 * `delivery` narrows the last stages to that one parcel (what a rider sees);
 * `events` only supply times. `cancelled` orders show how far they got and stop.
 */
function stagesFor(order, { delivery = null, events = [] } = {}) {
  const status = order?.orderStatus;
  const rank = ORDER_RANK[status];
  const known = rank !== undefined; // cancelled / refunded orders carry no rank: use only what was recorded
  const pickup = order?.shippingMethod === "PICKUP";
  const at = (event) => events.filter((e) => e.event === event).map((e) => e.createdAt).sort((a, b) => new Date(a) - new Date(b))[0] || null;

  const delivered = (known && rank >= 6) || Boolean(order?.isDelivered) || delivery?.status === "DELIVERED";
  let reached = {
    PAID: Boolean(order?.paidAt) || ["PAID", "REFUNDED", "DISPUTED"].includes(order?.paymentStatus) || (known && rank >= 1 && order?.paymentMethod === "CASH_ON_DELIVERY"),
    ACCEPTED: Boolean(order?.acceptedAt) || (known && rank >= 2),
    PREPARING: (known && rank >= 2) || Boolean(order?.preparedAt),
    PACKAGED: Boolean(order?.preparedAt && order?.packagedAt) || (delivery ? Boolean(delivery.readyAt) : known && rank >= 3),
    READY: delivery ? Boolean(delivery.readyAt) : known && rank >= 3,
    COLLECTED: delivery ? Boolean(delivery.pickedUpAt) || ["PICKED_UP", "OUT_FOR_DELIVERY", "DELIVERED"].includes(delivery.status) : known && rank >= 4,
    ON_THE_WAY: delivery ? ["OUT_FOR_DELIVERY", "DELIVERED"].includes(delivery.status) : known && rank >= 5,
    DELIVERED: delivered,
  };
  // A buyer collecting in the store has no courier: those two stages are done once it is handed over.
  if (pickup && !delivery) reached = { ...reached, COLLECTED: delivered, ON_THE_WAY: delivered };
  // Each stage implies the ones before it (the order can't skip one).
  const keys = STAGES.map((s) => s.key);
  for (let i = keys.length - 1; i > 0; i -= 1) if (reached[keys[i]]) reached[keys[i - 1]] = true;

  const times = {
    PAID: order?.paidAt,
    ACCEPTED: order?.acceptedAt,
    PREPARING: null,
    PACKAGED: order?.packagedAt,
    READY: delivery?.readyAt,
    COLLECTED: delivery?.pickupVerifiedAt || delivery?.pickedUpAt || (!delivery && known && rank >= 4 ? order?.shippedAt : null),
    ON_THE_WAY: null,
    DELIVERED: delivery?.deliveredAt || order?.deliveredAt,
  };
  const stopped = !known && !delivered; // cancelled, refunded, returned, failed
  let currentTaken = false;
  return STAGES.map((stage) => {
    const done = reached[stage.key];
    let state = "upcoming";
    if (done) state = "completed";
    else if (!currentTaken && !stopped) { state = "current"; currentTaken = true; }
    const time = done ? (at(stage.event) || times[stage.key] || null) : null;
    return { key: stage.key, label: stage.label, state, at: time, ...(pickup && !delivery && ["COLLECTED", "ON_THE_WAY"].includes(stage.key) ? { note: "The buyer collects it in the store" } : {}) };
  });
}

/** An order's recorded events, oldest first. */
async function eventsFor(orderId) {
  return OrderEvent.find({ order: idOf(orderId) }).sort({ createdAt: 1 }).lean();
}

/** Event lists for many orders at once: { [orderId]: events[] }. */
async function eventsForMany(orderIds) {
  const ids = orderIds.map(idOf);
  if (!ids.length) return {};
  const rows = await OrderEvent.find({ order: { $in: ids } }).sort({ createdAt: 1 }).lean();
  const byOrder = {};
  for (const row of rows) (byOrder[idOf(row.order)] ||= []).push(row);
  return byOrder;
}

/**
 * The history a reader may see. Admins get everything, with who did it; others
 * get only the events that concern them, without people's ids or internal reasons.
 */
async function historyFor(events, role) {
  const allowed = role === "admin" ? null : role === "buyer" ? BUYER_EVENTS : role === "rider" ? RIDER_EVENTS : VENDOR_EVENTS;
  const shown = events.filter((e) => !allowed || allowed.has(e.event));
  const names = new Map();
  if (role === "admin") {
    const ids = [...new Set(shown.map((e) => idOf(e.actor)).filter(Boolean))];
    if (ids.length) for (const u of await User.find({ _id: { $in: ids } }).select("Fullname companyName").lean()) names.set(idOf(u), u.companyName || u.Fullname);
  }
  return shown.map((e) => ({
    id: idOf(e),
    event: e.event,
    label: EVENT_LABEL[e.event] || e.event,
    at: e.createdAt,
    ...(role === "admin"
      ? { from: e.fromStatus || null, to: e.toStatus || null, actorId: idOf(e.actor) || null, actorName: names.get(idOf(e.actor)) || null, actorRole: e.actorRole || null, reason: e.reason || null, reference: e.reference || null, deliveryId: idOf(e.delivery) || null }
      : { actorRole: e.actorRole && e.actorRole !== "super_admin" ? e.actorRole : e.actorRole ? "admin" : null }),
  }));
}

module.exports = { STAGES, EVENT_LABEL, record, log, stagesFor, eventsFor, eventsForMany, historyFor };
