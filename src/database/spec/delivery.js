// Ikiguzi riders and their delivery jobs (one per seller parcel of an order).
const { ref, str, int, num, money, bool, date, en, json } = require("./fields");
const { STATUSES } = require("../../config/delivery");

module.exports = [
  {
    model: "Rider", table: "riders", collection: "riders",
    fields: {
      user: ref("users", { required: true, unique: true, fk: false }),
      // Bicycle, motorcycle or car (walking is not a delivery vehicle).
      vehicleType: en(["MOTORCYCLE", "BICYCLE", "CAR"], { default: "MOTORCYCLE", required: true }),
      plateNumber: str({ len: 20 }),
      status: en(["PENDING", "APPROVED", "REJECTED", "SUSPENDED"], { default: "PENDING", required: true }),
      reviewNote: str({ len: 300 }),
      // The district the rider works in (Rwanda's 30, config/rwandaLocations.js).
      province: str({ len: 60 }),
      district: str({ len: 60 }),
      // Every district the rider delivers in (district/province are the first).
      districts: json([]),
      isOnline: bool(false),
      lat: num(),
      lng: num(),
      locationAt: date(),
      // From the phone's GPS with each fix, when it has them.
      heading: num(),
      speedMps: num(),
      accuracyM: num(),
    },
  },
  {
    model: "Delivery", table: "deliveries", collection: "deliveries",
    fields: {
      order: ref("orders", { required: true, fk: false }),
      vendor: ref("users", { required: true, fk: false }),
      store: ref("stores", { fk: false }),
      rider: ref("users", { fk: false }),
      status: en(STATUSES, { default: "READY_FOR_PICKUP", required: true }),
      pickupLat: num({ required: true }),
      pickupLng: num({ required: true }),
      pickupName: str({ len: 150, required: true }),
      pickupAddress: str({ len: 255 }),
      dropLat: num({ required: true }),
      dropLng: num({ required: true }),
      dropAddress: str({ len: 255 }),
      distanceKm: num({ required: true, default: 0 }),
      fee: money({ required: true, default: 0 }),
      // [{ rider, offeredAt, expiresAt, response: OFFERED|ACCEPTED|DECLINED|EXPIRED }]
      offers: json([]),
      rejectedBy: json([]),
      // Riders woken for this parcel (last seen nearby, or working its district).
      alerted: json([]),
      // When the seller was told no rider took it yet (and may deliver it).
      sellerAlertedAt: date(),
      offerExpiresAt: date(),
      codeAttempts: int({ required: true, default: 0 }),
      proofPhotoUrl: str({ len: 500 }),
      // [{ status, at, note }]
      history: json([]),
      assignedAt: date(),
      // When the seller marked the parcel ready. Parcels are offered as soon as
      // the seller starts preparing it (null until ready), so a rider can head over early.
      readyAt: date(),
      // Late pickup: reminded shortly before the deadline, flagged at it.
      pickupWarnedAt: date(),
      lateAt: date(),
      pickedUpAt: date(),
      deliveredAt: date(),
      // The smallest vehicle the seller says this parcel needs.
      minVehicle: en(["BICYCLE", "MOTORCYCLE", "CAR"], { default: "BICYCLE", required: true }),
      // The code the claiming rider shows the seller. The seller entering it is what
      // confirms collection; it is cleared the moment it works (never reusable).
      pickupCode: str({ len: 8 }),
      pickupCodeExpiresAt: date(),
      pickupCodeAttempts: int({ required: true, default: 0 }),
      pickupVerifiedAt: date(),
      pickupVerifiedBy: ref("users", { fk: false }),
      // Money after the buyer's code: NONE until delivered, then PENDING → SETTLING → SETTLED, or FAILED to retry.
      settlementStatus: en(["NONE", "PENDING", "SETTLING", "SETTLED", "FAILED"], { default: "NONE", required: true }),
      settlementError: str({ len: 300 }),
      settledAt: date(),
      // Why the last rider gave the parcel back.
      releaseReason: str({ len: 300 }),
      // The seller was told once that the rider is close.
      arrivingAlertedAt: date(),
      // "<orderId>:<sellerId>" while the job is live, null once cancelled. Unique: one live job per parcel.
      jobKey: str({ len: 60, unique: true }),
    },
  },
  {
    // Everything that happens to an order, append-only: one row per event, never edited.
    // It feeds the order timeline and the admin's audit view.
    model: "OrderEvent", table: "order_events", collection: "order_events", timestamps: "createdAt",
    fields: {
      order: ref("orders", { required: true, fk: false, index: true }),
      delivery: ref("deliveries", { fk: false }),
      event: str({ len: 40, required: true }),
      fromStatus: str({ len: 40 }),
      toStatus: str({ len: 40 }),
      actor: ref("users", { fk: false }),
      actorRole: str({ len: 30 }),
      reason: str({ len: 500 }),
      // A pickup/delivery verification or assignment this event belongs to.
      reference: str({ len: 80 }),
      meta: json({}),
    },
  },
];
