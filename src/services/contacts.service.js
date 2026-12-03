// Who an account may find in the message directory, and what it may see of them.
//
//  - Businesses (sellers, suppliers, Ikiguzi) are public: anyone may find them,
//    and sees what their store page shows. Their phone and email stay private,
//    as on the storefront.
//  - People are private. A buyer or delivery person is found only by someone
//    already dealing with them (an order from your store, a parcel you share),
//    and their phone/email only goes to who already sees it on that order.
//  - Admins manage every account, so they can find and see all of them.
const User = require("../models/User");
const Vendor = require("../models/Vendor");
const Supplier = require("../models/Supplier");
const Rider = require("../models/Rider");
const Order = require("../models/Order");
const Delivery = require("../models/Delivery");
const Product = require("../models/Product");
const Conversation = require("../models/Conversation");
const { ACTIVE } = require("../config/delivery");

const BUSINESS_ROLES = ["vendor", "supplier", "super_admin"];
const TYPES = { vendor: "vendor", supplier: "supplier", buyer: "buyer", delivery: "delivery", support: "super_admin" };
const LIMIT = 30;

const ids = (list) => [...new Set((list || []).filter(Boolean).map(String))];
const isAdmin = (u) => u.role === "super_admin";
const sells = (u) => ["vendor", "supplier"].includes(u.role) || (isAdmin(u) && u.isSellerEnabled);

/** The people this account already deals with, by how. */
async function relationsOf(viewer) {
  const me = viewer._id;
  // Buyers who ordered from my store, and riders who carried my parcels.
  const customers = sells(viewer) ? ids(await Order.distinct("user", { "items.vendor": me })) : [];
  const myRiders = sells(viewer) ? ids(await Delivery.distinct("rider", { vendor: me })) : [];

  // Riders carrying my parcels right now.
  const myOrders = (await Order.find({ user: me }).select("_id").lean()).map((o) => o._id);
  const comingToMe = myOrders.length ? ids(await Delivery.distinct("rider", { order: { $in: myOrders }, status: { $in: ACTIVE } })) : [];

  // As a delivery person: sellers I collect from, and the buyers of parcels I'm carrying now.
  let pickups = [];
  let dropoffs = [];
  if (viewer.role === "delivery") {
    const jobs = await Delivery.find({ rider: me }).select("vendor order status").lean();
    pickups = ids(jobs.map((j) => j.vendor));
    const live = jobs.filter((j) => ACTIVE.includes(j.status)).map((j) => j.order);
    dropoffs = live.length ? ids((await Order.find({ _id: { $in: live } }).select("user").lean()).map((o) => o.user)) : [];
  }

  return { customers, riders: ids([...myRiders, ...comingToMe]), sellers: pickups, recipients: dropoffs };
}
const everyoneIn = (r) => ids([...r.customers, ...r.riders, ...r.sellers, ...r.recipients]);

const profilesByUser = async (Model, userIds) => new Map(
  (userIds.length ? await Model.find({ user: { $in: userIds } }).lean() : []).map((p) => [String(p.user), p]),
);

/** The name a person goes by to this viewer. */
const displayName = (user, business, viewer) => {
  if (user.role === "super_admin" && !isAdmin(viewer)) return "Ikiguzi Support";
  return business?.businessName || (["vendor", "supplier"].includes(user.role) && user.companyName) || user.Fullname || "Ikiguzi user";
};

/**
 * The message directory. `q` filters by name; with no `q`, only `browse` lists
 * anyone (older apps send a short `q` and expect nothing back).
 */
async function search(viewer, { q = "", type = "", browse = false } = {}) {
  const term = String(q).trim();
  if (term.length < 2 && !browse) return [];

  const and = [];
  if (!isAdmin(viewer)) {
    const related = everyoneIn(await relationsOf(viewer));
    and.push({ $or: [{ role: { $in: BUSINESS_ROLES } }, ...(related.length ? [{ _id: { $in: related } }] : [])] });
  }
  if (term) {
    const pattern = new RegExp(term.slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    and.push({ $or: [{ Fullname: pattern }, { companyName: pattern }] });
  }
  const filter = {
    _id: { $ne: viewer._id },
    status: "ACTIVE",
    // Store staff speak as their store, so the store is what you message.
    isVendorStaff: { $ne: true },
    ...(TYPES[type] ? { role: TYPES[type] } : {}),
    ...(and.length ? { $and: and } : {}),
  };
  const users = await User.find(filter).select("Fullname companyName logoUrl avatarUrl role").sort({ companyName: 1, Fullname: 1 }).limit(LIMIT).lean();

  const [vendors, suppliers] = await Promise.all([
    profilesByUser(Vendor, users.filter((u) => u.role === "vendor").map((u) => u._id)),
    profilesByUser(Supplier, users.filter((u) => u.role === "supplier").map((u) => u._id)),
  ]);
  return users.map((u) => {
    const business = vendors.get(String(u._id)) || suppliers.get(String(u._id));
    const name = displayName(u, business, viewer);
    const hidden = u.role === "super_admin" && !isAdmin(viewer);
    return {
      _id: u._id,
      Fullname: hidden ? name : u.Fullname,
      companyName: hidden ? name : business?.businessName || u.companyName || "",
      logoUrl: business?.logoUrl || u.logoUrl || "",
      avatarUrl: hidden ? "" : u.avatarUrl || "",
      role: u.role,
      displayName: name,
    };
  });
}

const placeText = (value) => {
  if (!value) return "";
  if (typeof value === "string") return value;
  return [value.address, value.street, value.sector, value.district || value.cityDistrict, value.city, value.province].filter((x) => typeof x === "string" && x).join(", ");
};

/**
 * What `viewer` may see about `userId`, or null when they have no reason to
 * look (not a business, not someone they deal with, no conversation).
 */
async function profileFor(viewer, userId) {
  const user = await User.findById(userId).select("Fullname email phone companyName logoUrl avatarUrl role status createdAt description location category");
  if (!user) return null;
  const admin = isAdmin(viewer);
  const business = BUSINESS_ROLES.includes(user.role);
  const relations = await relationsOf(viewer);
  const key = String(user._id);
  const related = everyoneIn(relations).includes(key);
  if (!admin && !business && !related && !(await Conversation.findOne({ participants: { $all: [viewer._id, user._id] } }))) return null;

  const record = user.role === "vendor" ? await Vendor.findOne({ user: user._id }).lean()
    : user.role === "supplier" ? await Supplier.findOne({ user: user._id }).lean() : null;
  const hidden = user.role === "super_admin" && !admin;
  const profile = {
    id: key,
    role: user.role,
    name: displayName(user, record, viewer),
    personName: hidden || user.role === "super_admin" ? "" : user.Fullname,
    avatarUrl: hidden ? "" : user.avatarUrl || "",
    logoUrl: record?.logoUrl || user.logoUrl || "",
    memberSince: hidden ? null : user.createdAt,
  };

  if (user.role === "vendor" || user.role === "supplier") {
    profile.business = {
      name: record?.businessName || user.companyName || "",
      description: record?.description || user.description || "",
      category: record?.category || user.category || "",
      location: placeText(record?.location) || placeText(record?.address) || placeText(user.location),
      verificationStatus: record?.verificationStatus || "UNVERIFIED",
      rating: Number(record?.ratingAvg) || 0,
    };
    // A link only when the store page exists for the public (same rule as that page).
    if (user.role === "vendor" && record && record.status === "ACTIVE"
      && (record.verificationStatus === "VERIFIED" || (await Product.exists({ vendor: user._id, status: "ACTIVE" })))) {
      profile.business.storePath = `/vendors/${record._id}`;
    }
  }

  if (user.role === "delivery" && (admin || related)) {
    const rider = await Rider.findOne({ user: user._id }).lean();
    if (rider) {
      profile.delivery = {
        vehicleType: rider.vehicleType,
        plateNumber: rider.plateNumber || "",
        districts: rider.districts?.length ? rider.districts : [rider.district].filter(Boolean),
        status: admin ? rider.status : undefined,
      };
    }
  }

  // Phone and email: admins, and people who already see them on a shared order.
  const seesContact = admin || relations.customers.includes(key) || relations.riders.includes(key) || relations.recipients.includes(key);
  if (seesContact && !hidden) profile.contact = { phone: user.phone || "", email: user.email || "" };
  profile.contactPrivate = !seesContact;

  if (relations.customers.includes(key)) profile.ordersWithYou = (await Order.find({ user: user._id, "items.vendor": viewer._id }).select("_id").lean()).length;
  return profile;
}

module.exports = { search, profileFor, relationsOf, BUSINESS_ROLES };
