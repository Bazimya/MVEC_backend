// Ikiguzi riders (delivery people) deliver sellers' parcels:
//
//   buyer pays → the seller ACCEPTS the order and names the smallest vehicle it
//   needs → a delivery job per rider parcel is open to every approved rider
//   whose vehicle can carry it (first to claim wins, enforced in the database),
//   so one can head over while the seller prepares, prepares, packages it
//   → the seller marks it ready: the claiming rider's card turns green and the
//   rider gets a PICKUP CODE → the rider shows it, the seller types it in, and
//   that alone confirms collection → the rider heads to the buyer → the buyer's
//   DELIVERY CODE, typed by the rider, confirms delivery → money is settled.
//
// The two codes are separate (different purpose, storage and who may see them).
// A rider who declines is never offered that parcel again. Before collection a
// rider may give a parcel back, with a reason; after it only Ikiguzi can move it.
const crypto = require("crypto");
const orm = require("../database/orm");
const Delivery = require("../models/Delivery");
const Rider = require("../models/Rider");
const Order = require("../models/Order");
const Store = require("../models/Store");
const User = require("../models/User");
const VendorWallet = require("../models/VendorWallet");
const cfg = require("../config/delivery");
const handover = require("./handover.service");
const notifications = require("./notification.service");
const socketService = require("./socket.service");
const events = require("./orderEvents.service");

const httpError = (statusCode, message, code) => Object.assign(new Error(message), { statusCode, code });
const idOf = (v) => String(v?._id || v?.id || v || "");
const money = (n) => `${new Intl.NumberFormat("en-RW").format(Math.round(Number(n) || 0))} RWF`;
const kigaliTime = (d) => new Date(d).toLocaleTimeString("en-GB", { timeZone: "Africa/Kigali", hour: "2-digit", minute: "2-digit" });

const addressLine = (a = {}) => [a.street, a.sector, a.district || a.city].filter(Boolean).join(", ");
const withHistory = (delivery, status, note) => [...(delivery.history || []), { status, at: new Date(), note: note || cfg.LABELS[status] }];

/* ----------------------------- serializing ----------------------------- */

const SELLER_STEP_TEXT = {
  ACCEPTED: "accepted the order",
  PROCESSING: "is preparing the parcel",
  PREPARED: "has prepared the parcel",
  PACKAGED: "has packaged the parcel",
};

/** Where one parcel is, in the words the screens use. */
function parcelStage(delivery) {
  if (delivery.status === "DELIVERED") return "DELIVERED";
  if (delivery.status === "OUT_FOR_DELIVERY") return "ON_THE_WAY";
  if (delivery.status === "PICKED_UP") return "COLLECTED";
  if (delivery.status === "ASSIGNED") return delivery.readyAt ? "READY_FOR_PICKUP" : "CLAIMED";
  return "AVAILABLE";
}

/**
 * The rider's pickup code, made when it's needed: the claiming rider, parcel
 * ready, none yet (or the last one expired). Conditional, so two requests at
 * once agree on one code. Returns { code, expiresAt } (nulls when none applies).
 */
async function ensurePickupCode(delivery) {
  const now = new Date();
  if (delivery.pickupCode && delivery.pickupCodeExpiresAt && new Date(delivery.pickupCodeExpiresAt) > now) {
    return { code: delivery.pickupCode, expiresAt: delivery.pickupCodeExpiresAt };
  }
  const code = String(crypto.randomInt(100000, 1000000));
  const expiresAt = new Date(now.getTime() + cfg.settings().pickupCodeHours * 3600 * 1000);
  const made = await Delivery.updateOne(
    { _id: idOf(delivery), status: "ASSIGNED", $or: [{ pickupCode: null }, { pickupCodeExpiresAt: { $lte: now } }] },
    { $set: { pickupCode: code, pickupCodeExpiresAt: expiresAt } },
  );
  if (made.modifiedCount) return { code, expiresAt };
  const latest = await Delivery.findById(idOf(delivery)).select("pickupCode pickupCodeExpiresAt status").lean();
  return latest?.status === "ASSIGNED" && latest.pickupCode ? { code: latest.pickupCode, expiresAt: latest.pickupCodeExpiresAt } : { code: null, expiresAt: null };
}

/**
 * What a rider sees. Product photographs are never part of it: only pickup and
 * drop-off places, the order number, the vehicle needed, the fee and where the
 * parcel stands. Before claiming, not even the product names: the buyer's name,
 * phone, exact address and the item names appear once the parcel is theirs.
 */
async function serialize(delivery, { rider = null, reveal = false, order = null } = {}) {
  const o = order || (await Order.findById(delivery.order).select("orderNumber recipient customer items createdAt paidAt orderStatus shippingMethod isDelivered deliveredAt shippedAt acceptedAt preparedAt packagedAt paymentStatus paymentMethod").lean());
  const mine = Boolean(reveal && rider && idOf(delivery.rider) === idOf(rider.user));
  const ready = Boolean(delivery.readyAt);
  const items = (o?.items || []).filter((i) => idOf(i.vendor) === idOf(delivery.vendor));
  const here = rider?.lat != null ? { lat: rider.lat, lng: rider.lng } : null;
  // The pickup code is for the claiming rider alone, and only while they have to show it.
  const pickup = mine && ready && delivery.status === "ASSIGNED" ? await ensurePickupCode(delivery) : { code: null, expiresAt: null };
  return {
    id: idOf(delivery),
    orderId: idOf(delivery.order),
    orderNumber: o?.orderNumber || "",
    status: delivery.status,
    statusLabel: cfg.LABELS[delivery.status],
    // AVAILABLE | CLAIMED | READY_FOR_PICKUP | COLLECTED | ON_THE_WAY | DELIVERED
    stage: parcelStage(delivery),
    // Collecting is confirmed by the seller entering the pickup code, not by a rider's button.
    allowedNextStatuses: mine ? cfg.RIDER_STEPS[delivery.status] || [] : [],
    ready,
    readyAt: delivery.readyAt || null,
    waitingForSeller: !ready && ["READY_FOR_PICKUP", "ASSIGNED"].includes(delivery.status),
    pickupCode: pickup.code,
    pickupCodeExpiresAt: pickup.expiresAt,
    pickupCodeLocked: mine && (delivery.pickupCodeAttempts || 0) >= cfg.settings().pickupCodeMaxAttempts,
    minVehicle: delivery.minVehicle || "BICYCLE",
    minVehicleLabel: cfg.VEHICLE_LABEL[delivery.minVehicle || "BICYCLE"],
    progress: events.stagesFor(o || {}, { delivery }),
    canConfirm: mine && delivery.status === "OUT_FOR_DELIVERY",
    fee: Number(delivery.fee) || 0,
    distanceKm: Number(delivery.distanceKm) || 0,
    distanceToPickupKm: here ? Math.round(cfg.haversineKm(here.lat, here.lng, delivery.pickupLat, delivery.pickupLng) * 10) / 10 : null,
    pickup: { name: delivery.pickupName, address: delivery.pickupAddress || "", lat: delivery.pickupLat, lng: delivery.pickupLng },
    dropoff: mine
      ? { address: delivery.dropAddress || "", lat: delivery.dropLat, lng: delivery.dropLng }
      : { address: (delivery.dropAddress || "").split(", ").slice(-1)[0] || "", lat: null, lng: null },
    customer: mine ? { name: o?.recipient?.name || o?.customer?.name || "Buyer", phone: o?.recipient?.phone || o?.customer?.phone || "" } : null,
    // Names and counts only, and only for the rider who claimed it. Never an image.
    itemCount: items.reduce((n, i) => n + (Number(i.quantity) || 0), 0),
    items: mine ? items.map((i) => ({ name: i.name, quantity: i.quantity })) : [],
    offerExpiresAt: delivery.offerExpiresAt || null,
    assignedAt: delivery.assignedAt || null,
    pickedUpAt: delivery.pickedUpAt || null,
    deliveredAt: delivery.deliveredAt || null,
    createdAt: delivery.createdAt,
    history: delivery.history || [],
  };
}

const riderAccount = (rider, user) => ({
  id: idOf(rider),
  userId: idOf(rider.user),
  name: user?.Fullname || "",
  phone: user?.phone || "",
  vehicleType: rider.vehicleType,
  vehicleLabel: cfg.VEHICLE_LABEL[rider.vehicleType] || "",
  plateNumber: rider.plateNumber || "",
  province: rider.province || "",
  district: rider.district || "",
  districts: areaOf(rider),
  status: rider.status,
  reviewNote: rider.reviewNote || "",
  isOnline: Boolean(rider.isOnline),
  location: rider.lat != null ? { lat: rider.lat, lng: rider.lng, at: rider.locationAt } : null,
});

/* ------------------------- creating and offering ------------------------ */

/**
 * Turns the rider parcels of `vendorIds` into delivery jobs and offers them.
 * Called when a seller marks its part preparing (`ready: false`) and when it
 * marks it ready (a job made while preparing becomes ready).
 */
async function createForOrder(order, vendorIds, { ready = true, minVehicle } = {}) {
  const created = [];
  const vehicle = cfg.readVehicle(minVehicle) || "BICYCLE";
  const drop = order.shippingAddress?.lat != null ? { lat: order.shippingAddress.lat, lng: order.shippingAddress.lng } : null;
  for (const parcel of [...(order.shippingBreakdown || [])]) {
    if (parcel.method !== "RIDER" || !vendorIds.includes(idOf(parcel.vendor)) || !drop) continue;
    const vendorId = idOf(parcel.vendor);
    const existing = await Delivery.findOne({ order: order._id, vendor: vendorId, status: { $ne: "CANCELLED" } });
    if (existing) {
      if (ready && !existing.readyAt) await markReady(existing);
      continue;
    }
    const store = parcel.store ? await Store.findById(parcel.store).lean() : null;
    if (store?.pickupLat == null) continue;
    // The seller's decision is checked again here: if they have since switched Ikiguzi delivery off,
    // this parcel is theirs to deliver, not offered to delivery people.
    if (store.riderDelivery === false || store.riderDelivery === 0) {
      await switchParcelToSeller(order, vendorId, { event: "DELIVERY_METHOD_CHANGED", reason: "Ikiguzi delivery was switched off for this store" });
      continue;
    }
    const { km } = cfg.quote({ lat: store.pickupLat, lng: store.pickupLng }, drop);
    let delivery;
    try {
      delivery = await Delivery.create({
        order: order._id,
        vendor: vendorId,
        store: idOf(store),
        // One live job per parcel: a second create for the same parcel is refused by the database.
        jobKey: `${idOf(order)}:${vendorId}`,
        pickupLat: store.pickupLat,
        pickupLng: store.pickupLng,
        pickupName: store.storeName,
        pickupAddress: store.businessAddress || store.address?.street || "",
        dropLat: drop.lat,
        dropLng: drop.lng,
        dropAddress: addressLine(order.shippingAddress),
        distanceKm: km,
        fee: Number(parcel.fee) || 0,
        minVehicle: vehicle,
        readyAt: ready ? new Date() : null,
        history: [ready
          ? { status: "READY_FOR_SHIPMENT", at: new Date(), note: "Ready at the store" }
          : { status: "READY_FOR_PICKUP", at: new Date(), note: "The seller accepted it: open to delivery people" }],
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      // A concurrent accept created it first: use that one.
      const first = await Delivery.findOne({ order: order._id, vendor: vendorId, status: { $ne: "CANCELLED" } });
      if (first && ready && !first.readyAt) await markReady(first);
      continue;
    }
    created.push(delivery);
    await dispatch(delivery._id);
  }
  return created;
}

/**
 * The buyer paid. Riders hear nothing yet: a parcel is offered only once its
 * seller marks it preparing (sellerStarted) or ready. Sellers whose store has
 * no pickup pin are told to deliver it themselves.
 */
async function orderPaid(order) {
  await nudgePinless(order).catch(() => {});
  return [];
}

/**
 * A seller accepted its part of a paid order: its rider parcels are open to
 * every approved rider whose vehicle can carry them, right away, while the
 * seller prepares them.
 */
async function sellerStarted(order, vendorIds, { minVehicle } = {}) {
  return createForOrder(order, vendorIds, { ready: false, minVehicle });
}

/**
 * The seller marked the parcel ready. The rider who accepted early is told to
 * collect it, and their pickup time counts from now; with no rider yet, the
 * offer goes out again (riders who came into range meanwhile included).
 */
async function markReady(delivery) {
  const now = new Date();
  delivery.readyAt = now;
  delivery.history = withHistory(delivery, "READY_FOR_SHIPMENT", "The seller marked the parcel ready");
  await delivery.save();
  if (delivery.rider && delivery.status === "ASSIGNED") {
    const due = new Date(now.getTime() + cfg.settings().pickupMinutes * 60 * 1000);
    // The pickup code exists from this moment; only this rider can see it.
    await ensurePickupCode(delivery).catch(() => {});
    notifications.notify(delivery.rider, {
      type: "DELIVERY",
      title: "Package ready for pickup",
      message: `${delivery.pickupName} has your parcel ready. Collect it by ${kigaliTime(due)}: show the seller your pickup code.`,
      link: "/delivery/trip",
      sms: `Ikiguzi: your parcel at ${delivery.pickupName} is ready. Collect it by ${kigaliTime(due)}. Open the app for your pickup code.`,
    }).catch(() => {});
  } else if (!delivery.rider) {
    await dispatch(delivery._id);
  }
  return delivery;
}

/** A seller moved the order on: riders holding its parcels hear about it. */
async function sellerStepped(order, vendorIds, step) {
  const text = SELLER_STEP_TEXT[step];
  if (!text) return 0;
  const held = await Delivery.find({ order: order._id, vendor: { $in: vendorIds.map(String) }, status: "ASSIGNED", rider: { $ne: null } });
  for (const delivery of held) {
    if (delivery.readyAt) continue;
    delivery.history = withHistory(delivery, step, `The seller ${text}`);
    await delivery.save();
    notifications.notify(delivery.rider, {
      type: "DELIVERY",
      title: `${delivery.pickupName} ${text}`,
      message: "You'll get a message the moment the parcel is ready to collect.",
      link: "/delivery/trip",
    }).catch(() => {});
  }
  return held.length;
}

/** Riders who may be offered a job at `pickup` right now, nearest first. */
async function nearbyRiders(pickup, exclude, minVehicle) {
  const s = cfg.settings();
  const since = new Date(Date.now() - s.locationMaxAgeMinutes * 60 * 1000);
  const busy = new Set((await Delivery.find({ status: { $in: cfg.ACTIVE } }).select("rider").lean()).map((d) => idOf(d.rider)));
  const online = await Rider.find({ status: "APPROVED", isOnline: true, locationAt: { $gte: since } }).lean();
  return online
    // Only riders whose vehicle can carry it hear about it.
    .filter((r) => !exclude.has(idOf(r.user)) && !busy.has(idOf(r.user)) && cfg.canCarry(r.vehicleType, minVehicle))
    .map((r) => ({ rider: r, km: cfg.haversineKm(r.lat, r.lng, pickup.lat, pickup.lng) }))
    .filter((c) => c.km <= s.radiusKm)
    .sort((a, b) => a.km - b.km)
    .slice(0, s.maxOfferRecipients);
}

/** Offers an unassigned parcel to riders not yet asked. */
async function dispatch(deliveryId) {
  const delivery = await Delivery.findById(deliveryId);
  if (!delivery || delivery.rider || delivery.status !== "READY_FOR_PICKUP") return [];
  const s = cfg.settings();
  const asked = new Set([...(delivery.offers || []).map((o) => idOf(o.rider)), ...(delivery.rejectedBy || []).map(String)]);
  const candidates = await nearbyRiders({ lat: delivery.pickupLat, lng: delivery.pickupLng }, asked, delivery.minVehicle);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + s.offerTimeoutSeconds * 1000);
  delivery.offers = [
    ...(delivery.offers || []),
    ...candidates.map((c) => ({ rider: idOf(c.rider.user), offeredAt: now, expiresAt, response: "OFFERED" })),
  ];
  delivery.offerExpiresAt = expiresAt;
  await delivery.save();
  for (const c of candidates) {
    notifications.notify(c.rider.user, {
      type: "DELIVERY",
      title: `New delivery: ${money(delivery.fee)}`,
      message: `Pick up at ${delivery.pickupName}, ${Math.round(c.km * 10) / 10} km from you${delivery.readyAt ? "" : " (the seller is still preparing it)"}. Needs at least a ${cfg.VEHICLE_LABEL[delivery.minVehicle || "BICYCLE"].toLowerCase()}. Claim it before someone else does.`,
      link: `/delivery/offers/${idOf(delivery)}`,
      sms: `Ikiguzi: new delivery at ${delivery.pickupName} (${money(delivery.fee)}). Open the app to accept.`,
    }).catch(() => {});
  }
  await wakeRiders(delivery, new Set([...asked, ...candidates.map((c) => idOf(c.rider.user))]), { widen: !candidates.length && !asked.size }).catch((e) => console.error("[Delivery wake] failed:", e.message));
  return candidates.map((c) => idOf(c.rider.user));
}

/**
 * Riders who can't be offered the parcel by position yet but are probably
 * close: last seen within range (an old position, or offline), or working the
 * store's district (from its address, or looked up from its pin). With
 * `widen` (nobody in range), riders last seen up to twice the range count too.
 * Each is woken once per parcel and may then take it.
 */
async function wakeRiders(delivery, skip, { widen = false } = {}) {
  const s = cfg.settings();
  const already = new Set((delivery.alerted || []).map(String));
  const busy = new Set((await Delivery.find({ status: { $in: cfg.ACTIVE } }).select("rider").lean()).map((d) => idOf(d.rider)));
  const store = delivery.store ? await Store.findById(delivery.store).select("address businessAddress").lean() : null;
  const pinDistrict = await require("./geocode.service").districtOf(delivery.pickupLat, delivery.pickupLng).catch(() => null);
  const place = [pinDistrict, store?.address?.city, store?.businessAddress, delivery.pickupAddress].filter(Boolean).join(" ").toLowerCase();
  const reach = s.radiusKm * (widen ? 2 : 1);
  const riders = await Rider.find({ status: "APPROVED" }).lean();
  const woken = riders
    .filter((r) => { const id = idOf(r.user); return !skip.has(id) && !already.has(id) && !busy.has(id) && cfg.canCarry(r.vehicleType, delivery.minVehicle); })
    .map((r) => ({ r, km: r.lat != null ? cfg.haversineKm(r.lat, r.lng, delivery.pickupLat, delivery.pickupLng) : null }))
    // Near by position or district, or a rider we know nothing about yet (just approved:
    // no position, no district): they must hear about parcels too, not only people already placed.
    .filter(({ r, km }) => (km != null && km <= reach) || areaOf(r).some((d) => place.includes(String(d).toLowerCase())) || (r.lat == null && !areaOf(r).length))
    .slice(0, s.maxOfferRecipients);
  if (!woken.length) return [];
  await Delivery.updateOne({ _id: idOf(delivery) }, { $set: { alerted: [...already, ...woken.map(({ r }) => idOf(r.user))] } });
  for (const { r } of woken) {
    const ask = r.isOnline ? "Open Ikiguzi to see it and accept." : "Go online in Ikiguzi to take it.";
    notifications.notify(r.user, {
      type: "DELIVERY",
      title: `A parcel is waiting near you: ${money(delivery.fee)}`,
      message: `Pick up at ${delivery.pickupName}. ${ask}`,
      link: `/delivery/offers/${idOf(delivery)}`,
      sms: `Ikiguzi: a parcel is waiting at ${delivery.pickupName} (${money(delivery.fee)}). ${ask}`,
    }).catch(() => {});
  }
  return woken.map(({ r }) => idOf(r.user));
}

/** Offers whose time ran out go to the next riders (and to riders who came online). */
async function expireStaleOffers() {
  const stale = await Delivery.find({ status: "READY_FOR_PICKUP", rider: null, offerExpiresAt: { $lte: new Date() } }).select("_id").lean();
  for (const d of stale) await dispatch(d._id);
  return stale.length;
}

/* ------------------------------- the rider ------------------------------ */

async function riderOf(user) {
  const rider = await Rider.findOne({ user: idOf(user) });
  if (!rider) throw httpError(404, "Finish signing up as a rider first.", "RIDER_NOT_FOUND");
  return rider;
}

/** A rider must be approved (and not suspended) to see or take jobs. */
async function approvedRider(user) {
  const rider = await riderOf(user);
  if (rider.status !== "APPROVED") {
    throw httpError(403, {
      PENDING: "Your rider account is waiting for Ikiguzi's approval. You'll get a message once you can take deliveries.",
      REJECTED: `Your rider application was not approved${rider.reviewNote ? `: ${rider.reviewNote}` : "."}`,
      SUSPENDED: "Your rider account is suspended. Contact Ikiguzi support.",
    }[rider.status], `RIDER_${rider.status}`);
  }
  return rider;
}

async function profile(user) {
  const rider = await riderOf(user);
  return { rider: riderAccount(rider, await User.findById(idOf(user)).select("Fullname phone").lean()) };
}

/** { province, district } from one of Rwanda's 30 districts; {} when none is given. */
/**
 * The districts a rider delivers in, from `{ districts: [...] }` or the older
 * `{ district }`: { districts, district, province } (the first one leads).
 */
function readArea(body = {}, { required = false } = {}) {
  const { DISTRICTS, provinceOfDistrict } = require("../config/rwandaLocations");
  const raw = Array.isArray(body.districts) ? body.districts : body.district ? [body.district] : [];
  const wanted = [...new Set(raw.map((d) => String(d || "").trim().toLowerCase()).filter(Boolean))];
  if (!wanted.length) {
    if (required) throw httpError(400, "Choose at least one district you deliver in.");
    return {};
  }
  const districts = wanted.map((w) => DISTRICTS.find((d) => d.toLowerCase() === w));
  if (districts.some((d) => !d)) throw httpError(400, "Choose from Rwanda's districts.");
  return { districts, district: districts[0], province: provinceOfDistrict(districts[0]) };
}

const areaOf = (rider) => (rider.districts?.length ? rider.districts : rider.district ? [rider.district] : []);

/** The rider changes the districts they work in. { districts } or { district } */
async function setArea(user, body = {}) {
  const rider = await riderOf(user);
  Object.assign(rider, readArea(body, { required: true }));
  await rider.save();
  return { message: `You now deliver in ${rider.districts.join(", ")}.`, rider: riderAccount(rider, await User.findById(idOf(user)).select("Fullname phone").lean()) };
}

async function register(user, body = {}) {
  if (await Rider.findOne({ user: idOf(user) }).lean()) throw httpError(409, "You're already signed up as a rider.");
  // The rider's real vehicle decides which parcels they may carry. Walking isn't a delivery vehicle.
  // (An admin adding a courier who names no vehicle gets the smallest, so nothing is claimed that their vehicle can't carry.)
  const vehicleType = cfg.readVehicle(body.vehicleType) || (body.approved && !body.vehicleType ? "BICYCLE" : null);
  if (!vehicleType) throw httpError(400, "Choose your vehicle: bicycle, motorcycle or car.");
  const plateNumber = String(body.plateNumber || "").trim().toUpperCase().slice(0, 20);
  // Riders signing themselves up give their plate; an admin adding a rider vouches for them.
  if (!body.approved && ["MOTORCYCLE", "CAR"].includes(vehicleType) && plateNumber.length < 4) throw httpError(400, "Enter your plate number.");
  // The district they work in (the sign-up forms ask for it; older apps don't send it).
  const area = readArea(body);
  const rider = await Rider.create({ user: idOf(user), vehicleType, plateNumber: plateNumber || undefined, ...area, status: body.approved ? "APPROVED" : "PENDING" });
  if (!body.approved) {
    notifications.adminAlert({ title: "New rider to approve", message: "A rider signed up and is waiting for approval.", link: "/admin/riders" }).catch(() => {});
  }
  return rider;
}

/** A reading from the phone's GPS, or null when it's missing or out of range. */
const reading = (value, min, max) => {
  const n = Number(value);
  return value === null || value === undefined || value === "" || !Number.isFinite(n) || n < min || n > max ? null : n;
};

async function updateLocation(user, body = {}) {
  const rider = await riderOf(user);
  const point = cfg.readPin(body, { required: true, label: "your location" });
  rider.lat = point.lat;
  rider.lng = point.lng;
  rider.heading = reading(body.heading, 0, 360);
  rider.speedMps = reading(body.speedMps ?? body.speed, 0, 70);
  rider.accuracyM = reading(body.accuracyM ?? body.accuracy, 0, 10000);
  rider.locationAt = new Date();
  await rider.save();
  await tellSellerArriving(user, point).catch(() => {});
  return { location: { lat: point.lat, lng: point.lng, at: rider.locationAt } };
}

/** The first time a rider heading to a store gets close, the seller hears it once. */
async function tellSellerArriving(user, point) {
  const delivery = await Delivery.findOne({ rider: idOf(user), status: "ASSIGNED", arrivingAlertedAt: null });
  if (!delivery) return;
  if (cfg.haversineKm(point.lat, point.lng, delivery.pickupLat, delivery.pickupLng) > cfg.settings().arrivingKm) return;
  const marked = await Delivery.updateOne({ _id: idOf(delivery), arrivingAlertedAt: null }, { $set: { arrivingAlertedAt: new Date() } });
  if (!marked.modifiedCount) return;
  const order = await Order.findById(delivery.order).select("orderNumber").lean();
  notifications.notify(delivery.vendor, {
    type: "DELIVERY",
    title: "The delivery person is arriving",
    message: `They are at your door for order ${order?.orderNumber || ""}. ${delivery.readyAt ? "Ask for the pickup code and enter it in the order." : "The parcel isn't marked ready yet."}`,
    link: `/vendor/orders/${idOf(delivery.order)}`,
  }).catch(() => {});
}

/**
 * Takes a parcel back from the rider who accepted it (before pickup) and
 * offers it to other riders; never back to that rider.
 */
async function handBack(delivery, note, { reason } = {}) {
  const riderId = idOf(delivery.rider);
  delivery.rider = null;
  delivery.status = "READY_FOR_PICKUP";
  delivery.assignedAt = null;
  delivery.pickupWarnedAt = null;
  delivery.lateAt = null;
  delivery.offerExpiresAt = null;
  delivery.arrivingAlertedAt = null;
  // The next rider gets a fresh code: the old one (and any wrong tries on it) dies with this assignment.
  delivery.pickupCode = null;
  delivery.pickupCodeExpiresAt = null;
  delivery.pickupCodeAttempts = 0;
  if (reason) delivery.releaseReason = String(reason).slice(0, 300);
  delivery.rejectedBy = [...new Set([...(delivery.rejectedBy || []).map(String), riderId])];
  delivery.history = withHistory(delivery, "READY_FOR_PICKUP", note);
  await delivery.save();
  await dispatch(delivery._id);
  return riderId;
}

/** Going offline hands parcels not yet picked up back to the pool. */
async function setAvailability(user, body = {}) {
  const rider = await approvedRider(user);
  rider.isOnline = body.isOnline === undefined ? !rider.isOnline : Boolean(body.isOnline);
  await rider.save();
  let handedBack = 0;
  if (!rider.isOnline) {
    const assigned = await Delivery.find({ rider: idOf(user), status: "ASSIGNED" });
    for (const delivery of assigned) {
      await handBack(delivery, "The rider went offline; offered to others", { reason: "The delivery person went offline" });
      await logAssignmentEvent(delivery, "ASSIGNMENT_RELEASED", { actor: user, role: "delivery", reason: "The delivery person went offline before collecting it" });
      handedBack += 1;
    }
  }
  return { rider: riderAccount(rider, await User.findById(idOf(user)).select("Fullname phone").lean()), handedBack };
}

const wasOffered = (delivery, userId) =>
  (delivery.offers || []).some((o) => idOf(o.rider) === userId) || (delivery.alerted || []).map(String).includes(userId);

/** Of these jobs' stores, the ids that currently let Ikiguzi delivery people deliver. */
async function storesUsingIkiguzi(jobs) {
  const ids = [...new Set(jobs.map((d) => idOf(d.store)).filter(Boolean))];
  if (!ids.length) return new Set();
  const stores = await Store.find({ _id: { $in: ids } }).select("riderDelivery").lean();
  return new Set(stores.filter((s) => s.riderDelivery !== false && s.riderDelivery !== 0).map((s) => idOf(s)));
}

/** Writes one assignment event (claimed, given back…) with the order it belongs to. */
async function logAssignmentEvent(delivery, event, { actor, role, reason, from, to } = {}) {
  await events.log({
    order: delivery.order, delivery, event, from: from || delivery.status, to: to || undefined,
    actor, role, reason, reference: `delivery:${idOf(delivery)}`,
  });
}

/**
 * Every open parcel this rider could carry: approved, vehicle big enough, not one
 * they turned down. Nothing else gates seeing it (being online, having a position, or
 * having been "offered" it), so a rider approved a minute ago sees what's there.
 * Nearest first; parcels with no known distance last. `online` and `busy` tell the
 * app whether they can claim it right now.
 */
async function listAvailable(user) {
  const rider = await approvedRider(user);
  const me = idOf(user);
  const busy = Boolean(await Delivery.findOne({ rider: me, status: { $in: cfg.ACTIVE } }).select("_id").lean());
  const open = await Delivery.find({ status: "READY_FOR_PICKUP", rider: null }).lean();
  const allowed = await storesUsingIkiguzi(open);
  const eligible = open
    .filter((d) => allowed.has(idOf(d.store)) && !(d.rejectedBy || []).map(String).includes(me) && cfg.canCarry(rider.vehicleType, d.minVehicle))
    .map((d) => ({ d, km: rider.lat != null ? cfg.haversineKm(rider.lat, rider.lng, d.pickupLat, d.pickupLng) : null }))
    .sort((a, b) => (a.km ?? Infinity) - (b.km ?? Infinity));
  return {
    deliveries: await Promise.all(eligible.map(({ d }) => serialize(d, { rider }))),
    online: Boolean(rider.isOnline),
    busy,
    vehicleType: rider.vehicleType,
    radiusKm: cfg.settings().radiusKm,
  };
}

async function active(user) {
  const rider = await riderOf(user);
  const delivery = await Delivery.findOne({ rider: idOf(user), status: { $in: cfg.ACTIVE } }).sort({ assignedAt: -1 }).lean();
  return { delivery: delivery ? await serialize(delivery, { rider, reveal: true }) : null };
}

/** One parcel, for the rider who opened its notification. */
async function offerFor(user, deliveryId) {
  const rider = await riderOf(user);
  const me = idOf(user);
  const delivery = await Delivery.findById(deliveryId).lean();
  if (!delivery) throw httpError(404, "This delivery no longer exists.");
  if (idOf(delivery.rider) === me) {
    return { delivery: await serialize(delivery, { rider, reveal: true }), mine: true, canTake: false, online: Boolean(rider.isOnline) };
  }
  if (delivery.status === "CANCELLED") throw httpError(410, "The buyer's order was cancelled, so this parcel isn't needed.", "OFFER_GONE");
  if (delivery.rider || delivery.status !== "READY_FOR_PICKUP") throw httpError(410, "Another rider already took this parcel.", "OFFER_GONE");
  if ((delivery.rejectedBy || []).map(String).includes(me)) throw httpError(410, "You turned this parcel down.", "OFFER_GONE");
  // A delivery person never sees a parcel their vehicle can't carry, nor one whose seller delivers it themselves.
  if (!cfg.canCarry(rider.vehicleType, delivery.minVehicle)) throw httpError(403, `This parcel needs at least a ${cfg.VEHICLE_LABEL[delivery.minVehicle || "BICYCLE"].toLowerCase()}, and your registered vehicle can't carry it.`, "VEHICLE_TOO_SMALL");
  if (!(await storesUsingIkiguzi([delivery])).has(idOf(delivery.store))) throw httpError(410, "The seller delivers this order themselves.", "OFFER_GONE");
  const busy = Boolean(await Delivery.findOne({ rider: me, status: { $in: cfg.ACTIVE } }).select("_id").lean());
  return {
    delivery: await serialize(delivery, { rider }),
    mine: false,
    canTake: rider.status === "APPROVED" && !busy,
    tooSmall: false,
    online: Boolean(rider.isOnline),
  };
}

async function accept(user, deliveryId) {
  const rider = await approvedRider(user);
  const me = idOf(user);
  if (await Delivery.findOne({ rider: me, status: { $in: cfg.ACTIVE } }).lean()) {
    throw httpError(409, "Finish your current delivery first.", "RIDER_BUSY");
  }
  const current = await Delivery.findById(deliveryId).lean();
  if (!current) throw httpError(404, "This delivery no longer exists.");
  const km = rider.lat != null ? cfg.haversineKm(rider.lat, rider.lng, current.pickupLat, current.pickupLng) : null;
  // The vehicle must fit: enforced here and again inside the update below.
  if (!cfg.canCarry(rider.vehicleType, current.minVehicle)) {
    throw httpError(403, `This parcel needs at least a ${cfg.VEHICLE_LABEL[current.minVehicle || "BICYCLE"].toLowerCase()}. Your registered vehicle is a ${cfg.VEHICLE_LABEL[rider.vehicleType].toLowerCase()}.`, "VEHICLE_TOO_SMALL");
  }
  if (current.status === "READY_FOR_PICKUP" && !(await storesUsingIkiguzi([current])).has(idOf(current.store))) {
    throw httpError(410, "The seller delivers this order themselves.", "OFFER_GONE");
  }
  if ((current.rejectedBy || []).map(String).includes(me)) throw httpError(409, "You gave this parcel up, so it isn't offered to you again.", "OFFER_GONE");
  const now = new Date();
  // First to claim wins. The update only applies while nobody has the parcel, it is still
  // open, and its vehicle requirement is one this rider's vehicle meets (the seller may have
  // changed it a moment ago). Two riders can never both succeed.
  const fitting = cfg.VEHICLES.filter((v) => cfg.canCarry(rider.vehicleType, v));
  const claimed = await Delivery.updateOne(
    { _id: current._id, rider: null, status: "READY_FOR_PICKUP", minVehicle: { $in: fitting } },
    { $set: { rider: me, status: "ASSIGNED", assignedAt: now, pickupWarnedAt: null, lateAt: null, arrivingAlertedAt: null, pickupCodeAttempts: 0 } },
  );
  if (!claimed.modifiedCount) {
    const latest = await Delivery.findById(current._id).select("rider status minVehicle").lean();
    if (latest && !latest.rider && latest.status === "READY_FOR_PICKUP") throw httpError(403, "The seller changed the vehicle this parcel needs, and yours can't carry it.", "VEHICLE_TOO_SMALL");
    throw httpError(409, "Another rider already took this delivery.", "DELIVERY_ALREADY_ASSIGNED");
  }

  // Claiming a delivery means they are working: no separate "go online" step stands in the way.
  if (!rider.isOnline) { rider.isOnline = true; await rider.save(); }
  const delivery = await Delivery.findById(current._id);
  delivery.offers = (delivery.offers || []).map((o) => ({ ...o, response: idOf(o.rider) === me ? "ACCEPTED" : o.response === "OFFERED" ? "EXPIRED" : o.response }));
  delivery.history = withHistory(delivery, "ASSIGNED", "A rider claimed it and is heading to the store");
  await delivery.save();

  const name = (await User.findById(me).select("Fullname").lean())?.Fullname || "A rider";
  const claimedOrder = await Order.findById(delivery.order).select("orderNumber user recipient items shippingMethod orderStatus paidAt acceptedAt preparedAt packagedAt");
  await logAssignmentEvent(delivery, "RIDER_ASSIGNED", { actor: user, role: "delivery", from: "READY_FOR_PICKUP", to: "ASSIGNED" });
  if (claimedOrder) notifications.riderAssigned(claimedOrder, delivery, { riderName: name, vehicleLabel: cfg.VEHICLE_LABEL[rider.vehicleType] }).catch(() => {});
  const due = new Date(now.getTime() + cfg.settings().pickupMinutes * 60 * 1000);
  const away = km != null ? ` (${Math.round(km * 10) / 10} km away)` : "";
  return {
    delivery: await serialize(delivery, { rider, reveal: true }),
    message: delivery.readyAt
      ? `Head to ${delivery.pickupName}${away} and collect it by ${kigaliTime(due)}.`
      : `${delivery.pickupName}${away} is still preparing the parcel. You'll get a message the moment it's ready to collect.`,
  };
}

async function reject(user, deliveryId) {
  await approvedRider(user);
  const me = idOf(user);
  const delivery = await Delivery.findById(deliveryId);
  if (!delivery) throw httpError(404, "This delivery no longer exists.");
  if (delivery.rider && idOf(delivery.rider) !== me) throw httpError(409, "Another rider already took this delivery.");
  if (idOf(delivery.rider) === me) throw httpError(409, "You already accepted this delivery. Go offline to hand it back before pickup.");
  delivery.rejectedBy = [...new Set([...(delivery.rejectedBy || []).map(String), me])];
  delivery.offers = (delivery.offers || []).map((o) => (idOf(o.rider) === me ? { ...o, response: "DECLINED" } : o));
  await delivery.save();
  await dispatch(delivery._id);
  return { declined: true };
}

/**
 * The rider genuinely can't do it: before collecting, they give the parcel back with a
 * reason. It returns to the open pool for other compatible riders (never to them again),
 * and the seller, buyer and admins are told. After collection it can only be moved by
 * Ikiguzi (a controlled handover), never by the rider.
 */
async function release(user, deliveryId, body = {}) {
  await approvedRider(user);
  const reason = String(body.reason || "").trim();
  if (reason.length < 5) throw httpError(400, "Say why you can't complete this delivery (at least a few words).", "REASON_REQUIRED");
  const delivery = await Delivery.findOne({ _id: deliveryId, rider: idOf(user) });
  if (!delivery) throw httpError(404, "This delivery isn't assigned to you.");
  if (delivery.status !== "ASSIGNED") {
    throw httpError(409, "You already collected this parcel. Deliver it and confirm with the buyer's code, or contact Ikiguzi support if you can't.", "ALREADY_COLLECTED");
  }
  const riderName = (await User.findById(idOf(user)).select("Fullname").lean())?.Fullname || "The delivery person";
  await handBack(delivery, `The delivery person gave it back: ${reason.slice(0, 120)}`, { reason });
  const order = await Order.findById(delivery.order).select("orderNumber user");
  await logAssignmentEvent(delivery, "ASSIGNMENT_RELEASED", { actor: user, role: "delivery", from: "ASSIGNED", to: "READY_FOR_PICKUP", reason });
  notifications.notify(delivery.vendor, {
    type: "DELIVERY", title: "A new delivery person is being found",
    message: `${riderName} can't come after all (${reason.slice(0, 100)}). Ikiguzi is offering your parcel to other delivery people.`, link: `/vendor/orders/${idOf(delivery.order)}`,
  }).catch(() => {});
  if (order) {
    notifications.notify(order.user, {
      type: "DELIVERY", title: `Finding another delivery person for ${order.orderNumber}`,
      message: "The first delivery person couldn't come, so your parcel was offered to others. Nothing else for you to do.", link: `/orders/${idOf(order)}`,
    }).catch(() => {});
    notifications.deliveryException(order, { title: "A delivery person gave a parcel back", message: `${riderName}: ${reason.slice(0, 150)}` }).catch(() => {});
  }
  return { released: true };
}

/** The order follows its parcels: shipped once one is collected, out for delivery once one is on its way. */
async function followOrder(order, step, at = new Date()) {
  const flow = ["CONFIRMED", "PROCESSING", "READY_FOR_SHIPMENT", "SHIPPED", "OUT_FOR_DELIVERY"];
  if (!order || flow.indexOf(order.orderStatus) >= flow.indexOf(step)) return order;
  order.orderStatus = step;
  if (!order.shippedAt) order.shippedAt = at;
  await order.save();
  socketService.emitOrderStatusUpdate(order);
  return order;
}

/**
 * The rider sets off for the buyer. This is the only step a rider takes by
 * themselves: collecting is confirmed by the seller entering the pickup code,
 * and delivery by the buyer's code.
 */
async function updateStatus(user, deliveryId, body = {}) {
  const rider = await approvedRider(user);
  const delivery = await Delivery.findOne({ _id: deliveryId, rider: idOf(user) });
  if (!delivery) throw httpError(404, "This delivery isn't assigned to you.");
  const next = String(body.status || "").toUpperCase();
  if (next === "PICKED_UP") {
    throw httpError(409, "You can't confirm collection yourself. Show the seller your pickup code: when they enter it, the parcel counts as collected.", "PICKUP_NEEDS_SELLER_CODE");
  }
  if (!(cfg.RIDER_STEPS[delivery.status] || []).includes(next)) {
    throw httpError(409, `This delivery is ${cfg.LABELS[delivery.status].toLowerCase()}; that step isn't possible now.`, "INVALID_STEP");
  }
  // Only from collected, and only once: the update re-checks the status.
  const moved = await Delivery.updateOne({ _id: delivery._id, rider: idOf(user), status: "PICKED_UP" }, { $set: { status: "OUT_FOR_DELIVERY" } });
  if (!moved.modifiedCount) throw httpError(409, "This delivery already moved on.", "INVALID_STEP");
  const fresh = await Delivery.findById(delivery._id);
  fresh.history = withHistory(fresh, "OUT_FOR_DELIVERY");
  await fresh.save();

  const order = await followOrder(await Order.findById(fresh.order), "OUT_FOR_DELIVERY");
  await logAssignmentEvent(fresh, "ON_THE_WAY", { actor: user, role: "delivery", from: "PICKED_UP", to: "OUT_FOR_DELIVERY" });
  if (order) {
    notifications.notify(order.user, {
      type: "DELIVERY",
      title: `Your parcel from ${fresh.pickupName} is on its way`,
      message: "Give the delivery person your 6-digit delivery code only when you have the parcel in hand.",
      link: `/orders/${idOf(order)}`,
      sms: { phone: order.recipient?.phone, text: `Ikiguzi: your parcel from ${fresh.pickupName} is on its way. Give the delivery person your delivery code only when you have it.` },
    }).catch(() => {});
  }
  return { delivery: await serialize(fresh, { rider, reveal: true, order }) };
}

/** What a seller sees of its parcel: who is coming and where it stands. Never a code. */
async function vendorParcel(delivery) {
  const d = delivery.toObject ? delivery.toObject() : delivery;
  const rider = d.rider ? await Rider.findOne({ user: idOf(d.rider) }).lean() : null;
  const user = d.rider ? await User.findById(idOf(d.rider)).select("Fullname phone").lean() : null;
  return {
    id: idOf(d),
    status: d.status,
    stage: parcelStage(d),
    ready: Boolean(d.readyAt),
    minVehicle: d.minVehicle || "BICYCLE",
    minVehicleLabel: cfg.VEHICLE_LABEL[d.minVehicle || "BICYCLE"],
    fee: Number(d.fee) || 0,
    pickupVerifiedAt: d.pickupVerifiedAt || null,
    pickupCodeLocked: (d.pickupCodeAttempts || 0) >= cfg.settings().pickupCodeMaxAttempts && d.status === "ASSIGNED",
    rider: rider ? { name: user?.Fullname || "", phone: user?.phone || "", vehicle: cfg.VEHICLE_LABEL[rider.vehicleType] || "", plateNumber: rider.plateNumber || "" } : null,
  };
}

/**
 * The seller changes the smallest vehicle an order needs. Before collection only: a
 * rider whose vehicle can no longer carry it is released (and told) and the parcel
 * returns to the pool for compatible riders. After collection it is refused.
 */
async function setMinVehicle({ actor, vendorIds, orderId, vehicle }) {
  const wanted = cfg.readVehicle(vehicle);
  if (!wanted) throw httpError(400, "Choose the smallest vehicle this order needs: bicycle, motorcycle or car.");
  const delivery = await Delivery.findOne({ order: idOf(orderId), vendor: { $in: vendorIds.map(String) }, status: { $ne: "CANCELLED" } });
  if (!delivery) throw httpError(409, "This order has no Ikiguzi delivery to set a vehicle for.", "NO_DELIVERY");
  if (["PICKED_UP", "OUT_FOR_DELIVERY", "DELIVERED"].includes(delivery.status)) {
    throw httpError(409, "The parcel was already collected, so its vehicle can't change.", "ALREADY_COLLECTED");
  }
  const previous = delivery.minVehicle || "BICYCLE";
  if (previous === wanted) return { delivery: await vendorParcel(delivery), released: false };
  const changed = await Delivery.updateOne({ _id: delivery._id, status: { $in: ["READY_FOR_PICKUP", "ASSIGNED"] } }, { $set: { minVehicle: wanted } });
  if (!changed.modifiedCount) throw httpError(409, "The parcel was just collected, so its vehicle can't change.", "ALREADY_COLLECTED");
  await events.log({ order: delivery.order, delivery, event: "VEHICLE_CHANGED", actor, reason: `${cfg.VEHICLE_LABEL[previous]} → ${cfg.VEHICLE_LABEL[wanted]}`, reference: `delivery:${idOf(delivery)}` });
  let released = false;
  const fresh = await Delivery.findById(delivery._id);
  if (fresh.status === "ASSIGNED" && fresh.rider) {
    const rider = await Rider.findOne({ user: idOf(fresh.rider) }).lean();
    if (!rider || !cfg.canCarry(rider.vehicleType, wanted)) {
      const riderId = await handBack(fresh, `The seller now needs at least a ${cfg.VEHICLE_LABEL[wanted].toLowerCase()}`, { reason: "The seller changed the vehicle this parcel needs" });
      await logAssignmentEvent(fresh, "ASSIGNMENT_RELEASED", { actor, reason: `The vehicle requirement became ${cfg.VEHICLE_LABEL[wanted]}; the delivery person's vehicle can't carry it`, from: "ASSIGNED", to: "READY_FOR_PICKUP" });
      notifications.notify(riderId, { type: "DELIVERY", title: "Delivery taken off you", message: `${fresh.pickupName} now needs at least a ${cfg.VEHICLE_LABEL[wanted].toLowerCase()}, which your vehicle can't carry. Don't collect it.`, link: "/delivery" }).catch(() => {});
      released = true;
    }
  } else if (fresh.status === "READY_FOR_PICKUP") {
    await dispatch(fresh._id).catch(() => {});
  }
  return { delivery: await vendorParcel(await Delivery.findById(delivery._id)), released };
}

/**
 * The seller confirms collection by typing the code the rider shows. A right code
 * does everything at once: the parcel is collected, the code dies, the order moves
 * on, the buyer and admins are told. The rider can't do this for themselves.
 * Wrong tries are counted in the database and lock the code (admins are told).
 * `vendorIds` are the seller ids the caller acts for; `actor` is who is typing.
 */
async function verifyPickup({ actor, vendorIds, orderId, code }) {
  const order = await Order.findById(orderId);
  if (!order) throw httpError(404, "Order not found.");
  const delivery = await Delivery.findOne({ order: idOf(order), vendor: { $in: vendorIds.map(String) }, status: { $ne: "CANCELLED" } });
  if (!delivery) throw httpError(409, "No delivery person is collecting this order from you.", "NO_DELIVERY");
  if (["PICKED_UP", "OUT_FOR_DELIVERY", "DELIVERED"].includes(delivery.status)) throw httpError(409, "This parcel was already collected.", "ALREADY_COLLECTED");
  if (delivery.status !== "ASSIGNED") throw httpError(409, "No delivery person has claimed this parcel yet.", "NOT_CLAIMED");
  if (!delivery.readyAt) throw httpError(409, "Mark the order ready for pickup first.", "PARCEL_NOT_READY");

  const { pickupCodeMaxAttempts } = cfg.settings();
  const typed = String(code || "").trim();
  // Every try is counted first, in the database, so the code can't be guessed by repeating the request.
  const counted = await Delivery.updateOne({ _id: delivery._id, status: "ASSIGNED", pickupCodeAttempts: { $lt: pickupCodeMaxAttempts } }, { $inc: { pickupCodeAttempts: 1 } });
  if (!counted.modifiedCount) throw httpError(423, "Too many wrong pickup codes. Ikiguzi support must confirm this collection.", "PICKUP_CODE_LOCKED");
  const attempts = (delivery.pickupCodeAttempts || 0) + 1;

  const stored = delivery.pickupCode || "";
  const expired = !stored || !delivery.pickupCodeExpiresAt || new Date(delivery.pickupCodeExpiresAt) <= new Date();
  const same = !expired && typed.length === stored.length && crypto.timingSafeEqual(Buffer.from(typed), Buffer.from(stored));
  if (!same) {
    await logAssignmentEvent(delivery, "PICKUP_FAILED", { actor, reason: expired ? "Pickup code expired or missing" : "Wrong pickup code", from: "ASSIGNED", to: "ASSIGNED" });
    const left = pickupCodeMaxAttempts - attempts;
    if (left <= 0) {
      notifications.deliveryException(order, { title: "Pickup code locked", message: `Too many wrong pickup codes at ${delivery.pickupName}. Confirm the collection by hand if the parcel did change hands.` }).catch(() => {});
    }
    if (expired) throw httpError(410, "This pickup code has expired. Ask the delivery person to open their app: it shows a fresh one.", "PICKUP_CODE_EXPIRED");
    throw httpError(400, left > 0 ? `That pickup code is wrong. ${left} attempt${left === 1 ? "" : "s"} left.` : "That pickup code is wrong. Pickup is now locked for Ikiguzi support.", "CODE_INVALID");
  }

  const now = new Date();
  // The code is spent in the same update that uses it: replaying it (or racing two requests) fails.
  const done = await Delivery.updateOne(
    { _id: delivery._id, status: "ASSIGNED", pickupCode: stored },
    { $set: { status: "PICKED_UP", pickedUpAt: now, pickupVerifiedAt: now, pickupVerifiedBy: idOf(actor), pickupCode: null, pickupCodeExpiresAt: null } },
  );
  if (!done.modifiedCount) throw httpError(409, "This parcel was already collected.", "ALREADY_COLLECTED");

  const fresh = await Delivery.findById(delivery._id);
  fresh.history = withHistory(fresh, "PICKED_UP", "The seller verified the pickup code");
  await fresh.save();
  await followOrder(order, "SHIPPED", now);
  const riderName = (await User.findById(idOf(fresh.rider)).select("Fullname").lean())?.Fullname || "";
  await logAssignmentEvent(fresh, "PICKUP_VERIFIED", { actor, from: "ASSIGNED", to: "PICKED_UP", reason: `Pickup code verified for ${riderName || "the delivery person"}` });
  notifications.pickupVerified(order, fresh, { riderName }).catch(() => {});
  notifications.notify(fresh.rider, {
    type: "DELIVERY", title: "Collected: start the delivery",
    message: `${fresh.pickupName} confirmed you have the parcel. Head to the buyer, then tap Start the delivery.`, link: "/delivery/trip",
  }).catch(() => {});
  return { delivery: await vendorParcel(fresh), message: "Pickup confirmed. The parcel is with the delivery person." };
}

/**
 * The buyer's 6-digit code, typed by the rider at the door, delivers the parcel.
 * Step 1 (one transaction): check the code and mark the parcel and order delivered.
 * Step 2 (`settleDelivery`): move the money. If step 2 fails the delivery stays
 * delivered; the failure is recorded for retry and admins are told.
 */
async function confirm(user, deliveryId, body = {}) {
  const rider = await approvedRider(user);
  const me = idOf(user);
  const delivery = await Delivery.findOne({ _id: deliveryId, rider: me });
  if (!delivery) throw httpError(404, "This delivery isn't assigned to you.");
  if (delivery.status !== "OUT_FOR_DELIVERY") {
    throw httpError(409, delivery.status === "DELIVERED" ? "This delivery is already confirmed." : "Start the delivery before confirming it.");
  }
  const { codeMaxAttempts } = cfg.settings();
  // Each try is counted atomically, so the code can't be guessed.
  const counted = await Delivery.updateOne({ _id: delivery._id, codeAttempts: { $lt: codeMaxAttempts } }, { $inc: { codeAttempts: 1 } });
  if (!counted.modifiedCount) throw httpError(423, "Too many wrong codes. Ikiguzi support must confirm this delivery.", "DELIVERY_CODE_LOCKED");

  const session = await orm.startSession();
  session.startTransaction();
  let order;
  let complete;
  try {
    order = await Order.findById(delivery.order).session(session);
    const typed = String(body.code || "").trim();
    const stored = order?.deliveryOtp || "";
    const same = stored && typed.length === stored.length && crypto.timingSafeEqual(Buffer.from(typed), Buffer.from(stored));
    if (!same) {
      await session.abortTransaction();
      const left = codeMaxAttempts - (delivery.codeAttempts || 0) - 1;
      await logAssignmentEvent(delivery, "DELIVERY_FAILED", { actor: user, role: "delivery", reason: "Wrong delivery code", from: "OUT_FOR_DELIVERY", to: "OUT_FOR_DELIVERY" });
      if (left <= 0 && order) notifications.deliveryException(order, { title: "Delivery code locked", message: "Too many wrong delivery codes. Confirm the delivery by hand if the buyer did receive it." }).catch(() => {});
      throw httpError(400, left > 0 ? `Wrong delivery code. ${left} attempt${left === 1 ? "" : "s"} left.` : "Wrong delivery code. This delivery is now locked for Ikiguzi support.", "CODE_INVALID");
    }
    if (order.paymentStatus !== "PAID" && order.paymentMethod !== "CASH_ON_DELIVERY") {
      await session.abortTransaction();
      throw httpError(409, "This order isn't paid, so it can't be delivered.");
    }
    const vendorId = idOf(delivery.vendor);
    ({ complete } = await handover.markDelivered({ order, vendorIds: [vendorId], session }));
    // Used once: a finished order's code stops existing. (A multi-seller order keeps it for the others.)
    if (complete) { order.deliveryOtp = null; await order.save({ session }); }
    delivery.status = "DELIVERED";
    delivery.deliveredAt = new Date();
    delivery.settlementStatus = "PENDING";
    if (body.proofPhotoUrl) delivery.proofPhotoUrl = String(body.proofPhotoUrl).slice(0, 500);
    delivery.history = withHistory(delivery, "DELIVERED", "Confirmed with the buyer's code");
    await delivery.save({ session });
    await session.commitTransaction();
  } catch (error) {
    if (session.inTransaction()) await session.abortTransaction();
    throw error;
  } finally {
    session.endSession();
  }

  socketService.emitOrderStatusUpdate(order);
  await logAssignmentEvent(delivery, "DELIVERY_VERIFIED", { actor: user, role: "delivery", from: "OUT_FOR_DELIVERY", to: "DELIVERED" });
  notifications.deliveryVerified(order, delivery, { complete }).catch(() => {});
  const settlement = await settleDelivery(delivery._id);
  return {
    delivery: await serialize(await Delivery.findById(delivery._id), { rider, reveal: true, order }),
    earned: Number(delivery.fee) || 0,
    settlement: settlement.status,
  };
}

/**
 * Moves the money for a delivered parcel, exactly once. Safe to call again at any
 * time (a retry, a double click, two workers): one caller wins the SETTLING claim,
 * and only HELD settlements are ever released. A failure never undoes the delivery:
 * it's recorded (FAILED + the reason) for the retry worker and the admins.
 */
async function settleDelivery(deliveryId) {
  const claim = await Delivery.updateOne(
    { _id: idOf(deliveryId), status: "DELIVERED", settlementStatus: { $in: ["PENDING", "FAILED"] } },
    { $set: { settlementStatus: "SETTLING", settlementError: null } },
  );
  if (!claim.modifiedCount) return { status: (await Delivery.findById(idOf(deliveryId)).select("settlementStatus").lean())?.settlementStatus || "NONE", ran: false };

  const delivery = await Delivery.findById(idOf(deliveryId));
  const vendorId = idOf(delivery.vendor);
  const session = await orm.startSession();
  session.startTransaction();
  try {
    const order = await Order.findById(delivery.order).session(session);
    const complete = order.orderStatus === "DELIVERED" || Boolean(order.isDelivered);
    await handover.settle({ order, vendorIds: [vendorId], riders: { [vendorId]: idOf(delivery.rider) }, complete, session });
    delivery.settlementStatus = "SETTLED";
    delivery.settledAt = new Date();
    delivery.settlementError = null;
    await delivery.save({ session });
    await session.commitTransaction();
    await events.log({ order: delivery.order, delivery, event: "SETTLEMENT_COMPLETED", from: "SETTLING", to: "SETTLED", role: "system", reference: `delivery:${idOf(delivery)}` });
    notifications.orderDelivered(order, { complete, vendorIds: [vendorId] }).catch(() => {});
    return { status: "SETTLED", ran: true };
  } catch (error) {
    if (session.inTransaction()) await session.abortTransaction();
    console.error(`[Settlement] delivery ${idOf(delivery)} failed:`, error.message);
    await Delivery.updateOne({ _id: idOf(delivery) }, { $set: { settlementStatus: "FAILED", settlementError: String(error.message).slice(0, 300) } });
    await events.log({ order: delivery.order, delivery, event: "SETTLEMENT_FAILED", from: "SETTLING", to: "FAILED", role: "system", reason: error.message, reference: `delivery:${idOf(delivery)}` });
    const failed = await Order.findById(delivery.order).select("orderNumber").lean();
    notifications.deliveryException(failed || { orderNumber: "", _id: delivery.order }, { title: "Payment settlement failed", message: "The delivery is confirmed but the money could not be released. It is retried automatically; you can retry it from the order." }).catch(() => {});
    return { status: "FAILED", ran: true, error: error.message };
  } finally {
    session.endSession();
  }
}

/** Failed (or stuck) settlements try again; run every minute. */
async function retrySettlements(now = new Date()) {
  const stuckBefore = new Date(now.getTime() - 10 * 60 * 1000);
  await Delivery.updateMany({ status: "DELIVERED", settlementStatus: "SETTLING", updatedAt: { $lte: stuckBefore } }, { $set: { settlementStatus: "FAILED" } });
  const due = await Delivery.find({ status: "DELIVERED", settlementStatus: "FAILED" }).select("_id").lean();
  let settled = 0;
  for (const d of due) if ((await settleDelivery(d._id)).status === "SETTLED") settled += 1;
  return { tried: due.length, settled };
}

async function history(user, { page = 1, limit = 20 } = {}) {
  const rider = await riderOf(user);
  const size = Math.min(50, Math.max(1, Number(limit) || 20));
  const skip = (Math.max(1, Number(page) || 1) - 1) * size;
  const filter = { rider: idOf(user), status: "DELIVERED" };
  const [rows, total] = await Promise.all([
    Delivery.find(filter).sort({ deliveredAt: -1 }).skip(skip).limit(size).lean(),
    Delivery.countDocuments(filter),
  ]);
  return { deliveries: await Promise.all(rows.map((d) => serialize(d, { rider, reveal: true }))), total, page: Number(page) || 1 };
}

/** Today's and all-time deliveries and earnings (Kigali day). */
async function stats(user) {
  const rider = await riderOf(user);
  const done = await Delivery.find({ rider: idOf(user), status: "DELIVERED" }).select("fee deliveredAt").lean();
  const kigaliDay = (d) => new Date(new Date(d).getTime() + 2 * 3600 * 1000).toISOString().slice(0, 10);
  const today = kigaliDay(new Date());
  const todays = done.filter((d) => kigaliDay(d.deliveredAt) === today);
  const sum = (rows) => rows.reduce((n, d) => n + (Number(d.fee) || 0), 0);
  return {
    isOnline: Boolean(rider.isOnline),
    status: rider.status,
    todayDeliveries: todays.length,
    todayEarnings: sum(todays),
    totalDeliveries: done.length,
    totalEarnings: sum(done),
  };
}

/** Money earned from delivered parcels, and what can be withdrawn now. */
async function wallet(user) {
  await riderOf(user);
  const w = (await VendorWallet.findOne({ vendor: idOf(user) }).lean()) || {};
  return {
    wallet: {
      available: Number(w.availableBalance) || 0,
      totalEarned: Number(w.totalEarned) || 0,
      totalWithdrawn: Number(w.totalWithdrawn) || 0,
      minimumWithdrawal: 1000,
    },
  };
}

/* ----------------------------- late pickups ----------------------------- */

/**
 * Parcels accepted but not collected (every minute, as in KitchenLink): the
 * rider is reminded shortly before the deadline, flagged at it (rider and
 * admins are told), and the parcel goes to another rider a while after it.
 */
async function checkLatePickups(now = new Date()) {
  const s = cfg.settings();
  const minutes = (n) => n * 60 * 1000;
  const counts = { warned: 0, flagged: 0, reassigned: 0 };
  const waitingPickup = await Delivery.find({ status: "ASSIGNED", rider: { $ne: null } });
  for (const delivery of waitingPickup) {
    // The pickup time counts from when the rider accepted, or from when the
    // parcel became ready if they accepted while the seller was preparing it.
    if (!delivery.assignedAt || !delivery.readyAt) continue;
    const from = Math.max(new Date(delivery.assignedAt).getTime(), new Date(delivery.readyAt).getTime());
    const dueAt = new Date(from + minutes(s.pickupMinutes));
    const reassignAt = new Date(dueAt.getTime() + minutes(s.reassignAfterMinutes));
    const riderId = idOf(delivery.rider);
    if (now >= reassignAt) {
      await handBack(delivery, `Not collected by ${kigaliTime(dueAt)}; offered to other riders`, { reason: "Not collected in time" });
      await logAssignmentEvent(delivery, "ASSIGNMENT_RELEASED", { reason: "The delivery person did not collect it in time", from: "ASSIGNED", to: "READY_FOR_PICKUP" });
      notifications.notify(riderId, {
        type: "DELIVERY", title: "Delivery given to another rider",
        message: `You didn't collect the parcel at ${delivery.pickupName} in time, so it went to another rider.`,
        link: "/delivery", sms: `Ikiguzi: you didn't collect the parcel at ${delivery.pickupName} in time. It went to another rider.`,
      }).catch(() => {});
      notifications.notify(delivery.vendor, {
        type: "DELIVERY", title: "A new rider is being found",
        message: "The rider didn't come in time. Ikiguzi is offering your parcel to other riders.", link: "/vendor/orders",
      }).catch(() => {});
      counts.reassigned += 1;
    } else if (now >= dueAt && !delivery.lateAt) {
      delivery.lateAt = now;
      delivery.history = withHistory(delivery, "ASSIGNED", `Not collected by ${kigaliTime(dueAt)}: late pickup`);
      await delivery.save();
      notifications.notify(riderId, {
        type: "DELIVERY", title: "Late pickup",
        message: `Collect the parcel at ${delivery.pickupName} now. At ${kigaliTime(reassignAt)} it goes to another rider.`,
        link: "/delivery/trip", sms: `Ikiguzi: collect the parcel at ${delivery.pickupName} now. At ${kigaliTime(reassignAt)} it goes to another rider.`,
      }).catch(() => {});
      notifications.adminAlert({
        title: "Late pickup",
        message: `A rider hasn't collected a parcel at ${delivery.pickupName}. It is re-offered at ${kigaliTime(reassignAt)}, or hand it back now.`,
        link: "/admin/deliveries",
      }).catch(() => {});
      counts.flagged += 1;
    } else if (now >= new Date(dueAt.getTime() - minutes(s.pickupWarnMinutes)) && !delivery.pickupWarnedAt && !delivery.lateAt) {
      delivery.pickupWarnedAt = now;
      await delivery.save();
      const left = Math.max(1, Math.ceil((dueAt - now) / 60000));
      notifications.notify(riderId, {
        type: "DELIVERY", title: `${left} minute${left === 1 ? "" : "s"} left to collect`,
        message: `Collect the parcel at ${delivery.pickupName} by ${kigaliTime(dueAt)}.`,
        link: "/delivery/trip", sms: `Ikiguzi: collect the parcel at ${delivery.pickupName} by ${kigaliTime(dueAt)}.`,
      }).catch(() => {});
      counts.warned += 1;
    }
  }
  return counts;
}

/** Admin: takes a parcel back from a rider who hasn't collected it and offers it to others. */
async function adminRelease(deliveryId, { note, admin } = {}) {
  const delivery = await Delivery.findById(deliveryId);
  if (!delivery) throw httpError(404, "This delivery no longer exists.");
  if (delivery.status !== "ASSIGNED") {
    throw httpError(409, delivery.status === "READY_FOR_PICKUP" ? "No rider has this parcel yet." : "The rider already collected this parcel; it can't be handed to someone else now.");
  }
  const reason = String(note || "").trim().slice(0, 200);
  if (reason.length < 10) throw httpError(400, "Say why Ikiguzi is stepping in (at least a few words). It is written to the audit record.", "REASON_REQUIRED");
  const riderId = await handBack(delivery, `Ikiguzi gave the parcel to another rider${reason ? `: ${reason}` : ""}`, { reason: reason || "Released by Ikiguzi" });
  await logAssignmentEvent(delivery, "ADMIN_INTERVENTION", { actor: admin, role: "admin", reason: `Released the assignment${reason ? `: ${reason}` : ""}`, from: "ASSIGNED", to: "READY_FOR_PICKUP" });
  notifications.notify(riderId, {
    type: "DELIVERY", title: "Delivery given to another rider",
    message: `Ikiguzi gave the parcel at ${delivery.pickupName} to another rider${reason ? `: ${reason}` : "."} Don't collect it.`,
    link: "/delivery", sms: `Ikiguzi: the parcel at ${delivery.pickupName} went to another rider. Don't collect it.`,
  }).catch(() => {});
  return { released: true };
}


/* ------------------------ exceptional admin intervention ----------------------- */

/**
 * The only way Ikiguzi moves an order's delivery: never an ordinary button, always with a
 * reason (10+ characters), the administrator's identity, and an immutable ADMIN_INTERVENTION
 * record of the status before and after. Actions:
 *   RELEASE_ASSIGNMENT  take it from the delivery person before collection (back to the pool)
 *   CONFIRM_PICKUP      the pickup happened but the code could not be verified
 *   HANDOVER            after collection: give the parcel to another approved, compatible delivery person
 *   CONFIRM_DELIVERY    the buyer got it but the code could not be entered
 *   RETRY_SETTLEMENT    move the money for a delivered parcel again
 */
async function intervene(admin, orderId, body = {}) {
  const action = String(body.action || "").toUpperCase();
  const reason = String(body.reason || "").trim();
  if (!["RELEASE_ASSIGNMENT", "CONFIRM_PICKUP", "HANDOVER", "CONFIRM_DELIVERY", "RETRY_SETTLEMENT"].includes(action)) {
    throw httpError(400, "Choose an action: release the assignment, confirm the pickup, hand the parcel over, confirm the delivery or retry the settlement.");
  }
  if (reason.length < 10) throw httpError(400, "Write the reason (at least 10 characters). It is kept in the audit record.", "REASON_REQUIRED");
  const filter = { order: idOf(orderId), status: { $ne: "CANCELLED" } };
  if (body.deliveryId) filter._id = idOf(body.deliveryId);
  const rows = await Delivery.find(filter);
  if (!rows.length) throw httpError(404, "This order has no Ikiguzi delivery to step into.");
  if (rows.length > 1) throw httpError(400, "This order has several parcels. Say which one with deliveryId.");
  const delivery = rows[0];
  const before = delivery.status;
  const order = await Order.findById(delivery.order);
  const note = (what) => events.record({ order, delivery, event: "ADMIN_INTERVENTION", from: before, to: delivery.status, actor: admin, role: admin.role, reason: `${action}: ${reason}`, reference: `delivery:${idOf(delivery)}`, meta: { action, what } });

  if (action === "RELEASE_ASSIGNMENT") {
    if (before !== "ASSIGNED") throw httpError(409, before === "READY_FOR_PICKUP" ? "No delivery person has this parcel yet." : "The parcel was already collected: use a handover instead.");
    const riderId = await handBack(delivery, `Ikiguzi took it back: ${reason.slice(0, 150)}`, { reason });
    await note("released");
    notifications.notify(riderId, { type: "DELIVERY", title: "Delivery given to another delivery person", message: `Ikiguzi took the parcel at ${delivery.pickupName} back. Don't collect it.`, link: "/delivery" }).catch(() => {});
    return { message: "The assignment was released and the parcel is open to other delivery people.", status: "READY_FOR_PICKUP" };
  }

  if (action === "CONFIRM_PICKUP") {
    if (before !== "ASSIGNED") throw httpError(409, "Only a claimed parcel that hasn't been collected can be confirmed as collected.");
    if (!delivery.readyAt) throw httpError(409, "The seller hasn't marked this parcel ready yet.");
    const now = new Date();
    const moved = await Delivery.updateOne({ _id: delivery._id, status: "ASSIGNED" }, { $set: { status: "PICKED_UP", pickedUpAt: now, pickupVerifiedAt: now, pickupVerifiedBy: idOf(admin), pickupCode: null, pickupCodeExpiresAt: null } });
    if (!moved.modifiedCount) throw httpError(409, "This parcel was just collected.");
    const fresh = await Delivery.findById(delivery._id);
    fresh.history = withHistory(fresh, "PICKED_UP", "Ikiguzi confirmed the pickup");
    await fresh.save();
    await followOrder(order, "SHIPPED", now);
    delivery.status = "PICKED_UP";
    await note("pickup confirmed");
    const riderName = (await User.findById(idOf(fresh.rider)).select("Fullname").lean())?.Fullname || "";
    notifications.pickupVerified(order, fresh, { riderName }).catch(() => {});
    notifications.notify(fresh.rider, { type: "DELIVERY", title: "Collected: start the delivery", message: "Ikiguzi confirmed you have the parcel. Head to the buyer.", link: "/delivery/trip" }).catch(() => {});
    return { message: "Pickup confirmed by Ikiguzi.", status: "PICKED_UP" };
  }

  if (action === "HANDOVER") {
    if (!["PICKED_UP", "OUT_FOR_DELIVERY"].includes(before)) throw httpError(409, "A handover is only for a parcel that was collected and is not yet delivered.");
    const toId = idOf(body.toRider);
    const target = toId ? await Rider.findOne({ user: toId }) : null;
    if (!target || target.status !== "APPROVED") throw httpError(400, "Choose an approved delivery person to take the parcel (toRider).");
    if (toId === idOf(delivery.rider)) throw httpError(400, "That delivery person already has the parcel.");
    if (!cfg.canCarry(target.vehicleType, delivery.minVehicle)) throw httpError(403, "That delivery person's vehicle can't carry this parcel.", "VEHICLE_TOO_SMALL");
    if (await Delivery.findOne({ rider: toId, status: { $in: cfg.ACTIVE } }).lean()) throw httpError(409, "That delivery person is already on a delivery.");
    const previous = idOf(delivery.rider);
    const moved = await Delivery.updateOne({ _id: delivery._id, status: before, rider: previous }, { $set: { rider: toId, assignedAt: new Date(), codeAttempts: 0 } });
    if (!moved.modifiedCount) throw httpError(409, "The parcel just changed hands.");
    const fresh = await Delivery.findById(delivery._id);
    fresh.history = withHistory(fresh, before, "Ikiguzi handed the parcel to another delivery person");
    await fresh.save();
    await note("handover");
    notifications.notify(previous, { type: "DELIVERY", title: "Parcel handed to someone else", message: `Ikiguzi gave the parcel from ${delivery.pickupName} to another delivery person.`, link: "/delivery" }).catch(() => {});
    notifications.notify(toId, { type: "DELIVERY", title: "A parcel was handed to you", message: `Take the parcel from ${delivery.pickupName} to the buyer and confirm with their delivery code.`, link: "/delivery/trip" }).catch(() => {});
    return { message: "The parcel was handed to the new delivery person.", status: before };
  }

  if (action === "CONFIRM_DELIVERY") {
    if (!["PICKED_UP", "OUT_FOR_DELIVERY"].includes(before)) throw httpError(409, "Only a collected parcel can be confirmed delivered.");
    const session = await orm.startSession();
    session.startTransaction();
    let complete;
    try {
      const fresh = await Order.findById(delivery.order).session(session);
      ({ complete } = await handover.markDelivered({ order: fresh, vendorIds: [idOf(delivery.vendor)], session }));
      if (complete) { fresh.deliveryOtp = null; await fresh.save({ session }); }
      const moved = await Delivery.updateOne({ _id: delivery._id, status: before }, { $set: { status: "DELIVERED", deliveredAt: new Date(), settlementStatus: "PENDING" } }, { session });
      if (!moved.modifiedCount) throw httpError(409, "The parcel just changed.");
      await session.commitTransaction();
    } catch (error) {
      if (session.inTransaction()) await session.abortTransaction();
      throw error;
    } finally {
      session.endSession();
    }
    delivery.status = "DELIVERED";
    await note("delivery confirmed");
    const done = await Order.findById(delivery.order);
    socketService.emitOrderStatusUpdate(done);
    notifications.deliveryVerified(done, delivery, { complete }).catch(() => {});
    const settlement = await settleDelivery(delivery._id);
    return { message: "Delivery confirmed by Ikiguzi.", status: "DELIVERED", settlement: settlement.status };
  }

  // RETRY_SETTLEMENT
  if (before !== "DELIVERED") throw httpError(409, "Only a delivered parcel has a settlement to retry.");
  if (delivery.settlementStatus === "SETTLED") throw httpError(409, "This parcel's money was already settled.");
  if (delivery.settlementStatus === "SETTLING") throw httpError(409, "The settlement is running right now. Try again in a minute.");
  await note("settlement retried");
  const result = await settleDelivery(delivery._id);
  return { message: result.status === "SETTLED" ? "The money was settled." : `The settlement ${String(result.status).toLowerCase()}.`, status: before, settlement: result.status };
}

/* -------------------------------- sellers ------------------------------- */

/** Parcels of an order cancelled before delivery are withdrawn from riders. */
async function cancelForOrder(orderId) {
  const open = await Delivery.find({ order: orderId, status: { $in: ["READY_FOR_PICKUP", ...cfg.ACTIVE] } });
  for (const delivery of open) {
    if (delivery.rider) {
      notifications.notify(delivery.rider, { type: "DELIVERY", title: "Delivery cancelled", message: `The order for ${delivery.pickupName} was cancelled. Don't collect it.`, link: "/delivery" }).catch(() => {});
    }
    delivery.status = "CANCELLED";
    delivery.jobKey = null;
    delivery.history = withHistory(delivery, "CANCELLED", "The order was cancelled");
    await delivery.save();
  }
}

/**
 * Parcels no rider took within `sellerFallbackMinutes`: the seller hears it
 * once and may deliver the parcel itself. Ikiguzi keeps offering it meanwhile.
 */
async function checkUnclaimed(now = new Date()) {
  const before = new Date(now.getTime() - cfg.settings().sellerFallbackMinutes * 60 * 1000);
  const waiting = await Delivery.find({ status: "READY_FOR_PICKUP", rider: null, sellerAlertedAt: null, createdAt: { $lte: before } });
  for (const delivery of waiting) {
    delivery.sellerAlertedAt = now;
    await delivery.save();
    notifications.notify(delivery.vendor, {
      type: "DELIVERY",
      title: "No rider has taken your parcel yet",
      message: "Ikiguzi keeps offering it to riders. If you'd rather not wait, deliver it yourself from the order: the delivery fee then goes to you.",
      link: `/vendor/orders/${idOf(delivery.order)}`,
    }).catch(() => {});
  }
  return waiting.length;
}

/**
 * The seller delivers a parcel no rider has taken: the rider job is withdrawn
 * and the parcel becomes the seller's own delivery (its fee goes to the seller
 * at hand-over, which the buyer's code confirms as usual).
 */
async function sellerDelivers(vendorIds, orderId, { actor, reason } = {}) {
  const order = await Order.findById(orderId);
  if (!order) throw httpError(404, "Order not found.");
  const ids = vendorIds.map(String);
  const parcel = (order.shippingBreakdown || []).find((p) => p.method === "RIDER" && ids.includes(idOf(p.vendor)));
  if (!parcel) throw httpError(409, "This parcel isn't waiting for an Ikiguzi rider.");
  await switchParcelToSeller(order, idOf(parcel.vendor), { actor, role: actor?.role, event: "DELIVERY_METHOD_CHANGED", reason: reason || "The seller delivers this parcel itself" });
  return { order };
}

/**
 * The parcel becomes the seller's own delivery. Only while no delivery person has claimed it:
 * the open job is withdrawn with a conditional update, so a claim that lands first wins and this
 * refuses. The delivery fee stays what the buyer paid; it now goes to the seller at hand-over.
 */
async function switchParcelToSeller(order, vendorId, { actor, role, event, reason } = {}) {
  const delivery = await Delivery.findOne({ order: order._id, vendor: vendorId, status: { $ne: "CANCELLED" } });
  if (delivery) {
    const withdrawn = await Delivery.updateOne(
      { _id: delivery._id, status: "READY_FOR_PICKUP", rider: null },
      { $set: { status: "CANCELLED", jobKey: null, history: withHistory(delivery, "CANCELLED", reason || "The seller delivers it") } },
    );
    if (!withdrawn.modifiedCount) {
      throw httpError(409, "A delivery person has already accepted this parcel. Ask Ikiguzi support if they can't come.", "RIDER_ASSIGNED");
    }
  }
  const parcels = [...(order.shippingBreakdown || [])];
  const at = parcels.findIndex((p) => idOf(p.vendor) === String(vendorId) && p.method === "RIDER");
  if (at === -1) return order;
  const parcel = parcels[at];
  parcels[at] = { ...parcel, method: "STANDARD", source: "seller", eta: "The seller delivers it", zoneName: "Seller delivery" };
  order.shippingBreakdown = parcels;
  await order.save();
  socketService.emitOrderStatusUpdate(order);
  await events.log({ order, delivery, event: event || "DELIVERY_METHOD_CHANGED", from: "RIDER", to: "SELLER", actor, role: role || (actor ? undefined : "system"), reason });
  notifications.notify(order.user, {
    type: "DELIVERY",
    title: `${parcel.storeName || "The seller"} is delivering your parcel`,
    message: "Give the seller your 6-digit delivery code only when you have the parcel in hand.",
    link: `/orders/${idOf(order)}`,
  }).catch(() => {});
  return order;
}

/**
 * The seller turned Ikiguzi delivery off for a store: every open job of that store that no
 * delivery person has claimed goes back to the seller. Jobs already claimed stay with the
 * delivery person who took them (they set off on the strength of it).
 */
async function withdrawOpenJobs(storeId, vendorId, actor) {
  const open = await Delivery.find({ store: idOf(storeId), status: "READY_FOR_PICKUP", rider: null }).select("order").lean();
  let withdrawn = 0;
  for (const job of open) {
    try {
      await sellerDelivers([idOf(vendorId)], job.order, { actor, reason: "The seller switched Ikiguzi delivery off for this store" });
      withdrawn += 1;
    } catch (error) {
      if (error.code !== "RIDER_ASSIGNED") console.error("[Delivery withdraw] failed:", error.message);
    }
  }
  const claimed = await Delivery.countDocuments({ store: idOf(storeId), status: { $in: cfg.ACTIVE } });
  return { withdrawn, keptWithDeliveryPeople: claimed };
}

/**
 * Recovery for an order the buyer paid for as seller delivery that the seller now wants Ikiguzi
 * delivery people to deliver. Never automatic: only the seller can ask, only while the parcel is
 * still with them, only if the store has a pickup pin and Ikiguzi delivery on, and only if the buyer's
 * address can be placed on the map. The fee the buyer paid stays as it was (it becomes the delivery
 * person's pay); the change is recorded in the order's history.
 */
async function useIkiguziDelivery({ actor, vendorIds, orderId, minVehicle }) {
  const order = await Order.findById(orderId);
  if (!order) throw httpError(404, "Order not found.");
  const ids = vendorIds.map(String);
  const parcels = [...(order.shippingBreakdown || [])];
  const at = parcels.findIndex((p) => ids.includes(idOf(p.vendor)) && !["RIDER", "PICKUP"].includes(p.method));
  if (at === -1) {
    throw httpError(409, parcels.some((p) => ids.includes(idOf(p.vendor)) && p.method === "RIDER") ? "This order is already open to Ikiguzi delivery people." : "This order can't be delivered by Ikiguzi delivery people (the buyer collects it, or it isn't yours).", "NOT_APPLICABLE");
  }
  if (order.paymentStatus !== "PAID") throw httpError(409, "Only a paid order can be handed to delivery people.", "NOT_PAID");
  if (order.shippingMethod === "PICKUP") throw httpError(409, "The buyer collects this order.", "NOT_APPLICABLE");
  if (["SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "COMPLETED", "CANCELLED", "REFUNDED", "RETURNED", "FAILED"].includes(order.orderStatus)) {
    throw httpError(409, "This order has already left the store or is closed, so its delivery can't change.", "TOO_LATE");
  }
  const parcel = parcels[at];
  const vendorId = idOf(parcel.vendor);
  const store = parcel.store ? await Store.findById(parcel.store).lean() : null;
  if (!store || store.pickupLat == null) throw httpError(409, "Set the store's pickup location first (Stores), so delivery people know where to collect.", "NO_PICKUP_PIN");
  if (store.riderDelivery === false || store.riderDelivery === 0) throw httpError(409, "Switch on Ikiguzi delivery workers for this store first (Delivery & Settlement).", "DELIVERY_OFF");
  let drop = order.shippingAddress?.lat != null ? { lat: order.shippingAddress.lat, lng: order.shippingAddress.lng } : null;
  if (!drop) {
    const placed = await require("./geocode.service").approximate(order.shippingAddress?.toObject?.() || order.shippingAddress || {});
    if (!placed) throw httpError(409, "The buyer's address can't be placed on the map, so a delivery person couldn't find it. This order stays with you.", "NO_BUYER_PIN");
    drop = { lat: placed.lat, lng: placed.lng };
    order.shippingAddress = { ...(order.shippingAddress?.toObject?.() || order.shippingAddress || {}), lat: drop.lat, lng: drop.lng };
  }
  if (!cfg.quote({ lat: store.pickupLat, lng: store.pickupLng }, drop).withinRange) {
    throw httpError(409, "The buyer is too far from this store for Ikiguzi delivery. This order stays with you.", "OUT_OF_RANGE");
  }
  parcels[at] = { ...parcel, method: "RIDER", source: "rider", eta: "Today, by an Ikiguzi rider", zoneName: "Ikiguzi rider" };
  order.shippingBreakdown = parcels;
  await order.save();
  await events.record({ order, event: "DELIVERY_METHOD_CHANGED", from: "SELLER", to: "RIDER", actor, role: actor?.role, reason: "The seller handed this order to Ikiguzi delivery people" });
  // Already prepared and packaged: ready for pickup now; otherwise open while it is being prepared.
  const ready = order.orderStatus === "READY_FOR_SHIPMENT";
  const accepted = Boolean(order.acceptedAt) || ["PROCESSING", "READY_FOR_SHIPMENT"].includes(order.orderStatus);
  if (accepted) await createForOrder(order, [vendorId], { ready, minVehicle });
  socketService.emitOrderStatusUpdate(order);
  return { order, message: accepted ? "Ikiguzi delivery people can now see and claim this order." : "This order will be offered to Ikiguzi delivery people as soon as you accept it." };
}

/**
 * The buyer paid for a parcel the seller delivers because its store has no
 * pickup pin: the seller is told how to let Ikiguzi riders carry the next ones.
 */
async function nudgePinless(order) {
  for (const parcel of order.shippingBreakdown || []) {
    if (!parcel.vendor || ["RIDER", "PICKUP"].includes(parcel.method)) continue;
    const store = parcel.store ? await Store.findById(parcel.store).select("pickupLat storeName").lean() : null;
    if (!store || store.pickupLat != null) continue;
    const owner = await User.findById(idOf(parcel.vendor)).select("role").lean();
    notifications.notify(parcel.vendor, {
      type: "DELIVERY",
      title: "Deliver this order yourself, or pin your store",
      message: `${store.storeName} has no pickup pin, so no Ikiguzi rider can collect this order: deliver it and confirm with the buyer's code. Put your store on the map so riders carry the next ones.`,
      link: owner?.role === "supplier" ? "/supplier/settings" : "/vendor/store",
    }).catch(() => {});
  }
}

/** Whether a rider (not the seller) carries this seller's parcel of the order. */
const isRiderParcel = (order, vendorId) =>
  (order.shippingBreakdown || []).some((p) => p.method === "RIDER" && idOf(p.vendor) === String(vendorId));

/* --------------------------------- admin -------------------------------- */

async function listRiders({ status } = {}) {
  const riders = await Rider.find(status ? { status } : {}).sort({ createdAt: -1 }).lean();
  const users = await User.find({ _id: { $in: riders.map((r) => idOf(r.user)) } }).select("Fullname phone").lean();
  const byId = new Map(users.map((u) => [idOf(u), u]));
  return { riders: riders.map((r) => riderAccount(r, byId.get(idOf(r.user)))) };
}

async function reviewRider(riderId, { status, note } = {}) {
  const next = String(status || "").toUpperCase();
  if (!["APPROVED", "REJECTED", "SUSPENDED"].includes(next)) throw httpError(400, "Choose approve, reject or suspend.");
  if (next !== "APPROVED" && String(note || "").trim().length < 5) throw httpError(400, "Say why, so the rider knows what to fix.");
  const rider = await Rider.findById(riderId);
  if (!rider) throw httpError(404, "Rider not found.");
  rider.status = next;
  rider.reviewNote = next === "APPROVED" ? null : String(note).trim().slice(0, 300);
  if (next !== "APPROVED") rider.isOnline = false;
  await rider.save();
  const text = { APPROVED: "You're approved. Go online in the Ikiguzi app to start taking deliveries.", REJECTED: `Your rider application was not approved: ${rider.reviewNote}`, SUSPENDED: `Your rider account was suspended: ${rider.reviewNote}` }[next];
  notifications.notify(rider.user, { type: "SYSTEM", title: "Your rider account", message: text, link: "/delivery", sms: `Ikiguzi: ${text}` }).catch(() => {});
  return { rider: riderAccount(rider, await User.findById(idOf(rider.user)).select("Fullname phone").lean()) };
}

module.exports = {
  sellerStarted,
  setArea,
  createForOrder, orderPaid, markReady, sellerStepped, dispatch, wakeRiders, expireStaleOffers, checkLatePickups, cancelForOrder, isRiderParcel,
  checkUnclaimed, sellerDelivers,
  register, profile, updateLocation, setAvailability, listAvailable, active, offerFor, accept, reject, release, updateStatus, confirm, history, stats, wallet,
  listRiders, reviewRider, adminRelease,
  withdrawOpenJobs, useIkiguziDelivery, switchParcelToSeller, intervene, verifyPickup, settleDelivery, retrySettlements, followOrder, handBack, setMinVehicle, vendorParcel, ensurePickupCode, logAssignmentEvent, serialize, parcelStage,
};
