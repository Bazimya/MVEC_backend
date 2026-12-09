// Sellers and suppliers ask Ikiguzi for a category that doesn't exist yet;
// they never create public categories themselves.
//
//   PENDING → UNDER_REVIEW → APPROVED (a new category, open to every seller)
//                          → REJECTED (with a reason)
//                          → MERGED   (pointed at an existing category)
//
// A request for a name that already exists, or that someone already asked
// for, is refused with the existing one, so the tree gets no duplicates.
const CategoryRequest = require("../models/CategoryRequest");
const Category = require("../models/Category");
const User = require("../models/User");
const categories = require("./category.service");
const notifications = require("./notification.service");
const orm = require("../database/orm");

const httpError = (statusCode, message, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });
const idOf = (v) => String(v?._id || v?.id || v || "");
const text = (v, max) => String(v ?? "").replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const OPEN = ["PENDING", "UNDER_REVIEW"];
const MAX_OPEN_PER_SELLER = 5;
const REQUESTERS = ["vendor", "supplier"];

const portal = (role) => (role === "supplier" ? "/supplier" : "/vendor");

async function create(user, body = {}) {
  if (!REQUESTERS.includes(user.role)) throw httpError(403, "Only sellers and suppliers can ask for a category.");
  const name = text(body.name, 80);
  if (name.length < 2) throw httpError(400, "Write the name of the category you need.");
  const parentId = body.parentId || null;
  const parent = parentId ? await categories.assertParent(null, parentId) : null;
  const slug = await categories.slugFor(name, parentId);

  const existing = await Category.findOne({ slug }).select("name active mergedIntoId").lean();
  if (existing) {
    const live = existing.active ? existing : existing.mergedIntoId ? await Category.findById(existing.mergedIntoId).select("name").lean() : null;
    throw httpError(409, live ? `"${live.name}" already exists. Choose it from the category list.` : `"${existing.name}" was switched off by Ikiguzi. Choose another category.`, { categoryId: live ? idOf(live) : null });
  }
  const asked = await CategoryRequest.findOne({ slug, status: { $in: OPEN } }).lean();
  if (asked) {
    throw httpError(409, idOf(asked.requester) === idOf(user)
      ? "You already asked for this category. Ikiguzi is reviewing it."
      : "Another seller already asked for this category. Ikiguzi is reviewing it, and you'll be able to choose it once it's approved.", { requestId: idOf(asked) });
  }
  if ((await CategoryRequest.countDocuments({ requester: idOf(user), status: { $in: OPEN } })) >= MAX_OPEN_PER_SELLER) {
    throw httpError(429, `You have ${MAX_OPEN_PER_SELLER} requests waiting. Wait for Ikiguzi to answer them first.`);
  }
  const request = await CategoryRequest.create({
    requester: idOf(user), requesterRole: user.role, name, slug, parent: parentId,
    description: text(body.description, 1000), reason: text(body.reason, 1000), status: "PENDING",
  });
  notifications.adminAlert({
    title: "New category request",
    message: `${name}${parent ? ` under ${parent.name}` : ""}: ${text(body.reason, 140) || "no reason given"}`,
    link: "/admin/catalog/requests",
  }).catch(() => {});
  return view(request);
}

function view(r) {
  const plain = r.toObject ? r.toObject() : r;
  return { ...plain, id: idOf(plain) };
}

async function mine(user) {
  const rows = await CategoryRequest.find({ requester: idOf(user) }).sort({ createdAt: -1 }).limit(100).lean();
  const names = await namesOf(rows);
  return rows.map((r) => ({ ...view(r), parentName: names.get(idOf(r.parent)) || null, categoryName: names.get(idOf(r.category)) || null }));
}

async function namesOf(rows) {
  const ids = [...new Set(rows.flatMap((r) => [r.parent, r.category]).filter(Boolean).map(idOf))];
  const cats = await Category.find({ _id: { $in: ids } }).select("name").lean();
  return new Map(cats.map((c) => [idOf(c), c.name]));
}

async function forAdmin({ status, q } = {}) {
  const filter = {};
  if (status) filter.status = String(status).toUpperCase();
  const rows = await CategoryRequest.find(filter).sort({ createdAt: -1 }).limit(500).lean();
  const needle = text(q, 80).toLowerCase();
  const people = new Map((await User.find({ _id: { $in: [...new Set(rows.map((r) => idOf(r.requester)))] } }).select("Fullname companyName email role").lean()).map((u) => [idOf(u), u]));
  const names = await namesOf(rows);
  return rows
    .filter((r) => !needle || r.name.toLowerCase().includes(needle) || (people.get(idOf(r.requester))?.companyName || "").toLowerCase().includes(needle))
    .map((r) => {
      const u = people.get(idOf(r.requester));
      return { ...view(r), parentName: names.get(idOf(r.parent)) || null, categoryName: names.get(idOf(r.category)) || null, requesterName: u?.companyName || u?.Fullname || "", requesterEmail: u?.email || "" };
    });
}

/**
 * Admin decision: { action: "UNDER_REVIEW" | "APPROVE" | "REJECT" | "MERGE",
 * name?, parentId?, categoryId? (MERGE), note? }. APPROVE may correct the name
 * and parent before the category is created. Only an open request can change.
 */
async function review(admin, id, body = {}) {
  if (!orm.isValidObjectId(id)) throw httpError(404, "Request not found.");
  const request = await CategoryRequest.findById(id);
  if (!request) throw httpError(404, "Request not found.");
  if (!OPEN.includes(request.status)) throw httpError(409, `This request was already ${request.status.toLowerCase().replace("_", " ")}.`);
  const action = String(body.action || "").toUpperCase();
  const note = text(body.note, 1000);
  const claim = async (status, extra = {}) => {
    const res = await CategoryRequest.updateOne(
      { _id: request._id, status: { $in: OPEN } },
      { $set: { status, reviewer: idOf(admin), reviewNote: note || null, reviewedAt: new Date(), ...extra } },
    );
    if (!res.modifiedCount) throw httpError(409, "Someone else answered this request first.");
  };
  let category = null;
  let message;
  if (action === "UNDER_REVIEW") {
    if (request.status === "UNDER_REVIEW") throw httpError(409, "This request is already under review.");
    await CategoryRequest.updateOne({ _id: request._id, status: "PENDING" }, { $set: { status: "UNDER_REVIEW", reviewer: idOf(admin) } });
    message = `Ikiguzi is reviewing your request for "${request.name}".`;
  } else if (action === "APPROVE") {
    category = await categories.create({
      name: body.name ?? request.name,
      parentId: body.parentId !== undefined ? body.parentId : request.parent,
      description: body.description ?? request.description,
    });
    await claim("APPROVED", { category: idOf(category) });
    message = `"${category.name}" is now a category. You can choose it for your products.`;
  } else if (action === "REJECT") {
    if (note.length < 5) throw httpError(400, "Tell the seller why, in a few words.");
    await claim("REJECTED");
    message = `Your request for "${request.name}" was not approved: ${note}`;
  } else if (action === "MERGE") {
    category = await categories.load(body.categoryId);
    if (!category.active) throw httpError(400, `${category.name} is switched off. Choose an active category.`);
    await claim("MERGED", { category: idOf(category) });
    message = `Use "${category.name}" for "${request.name}": Ikiguzi pointed your request at it.${note ? ` ${note}` : ""}`;
  } else {
    throw httpError(400, "Choose an action: UNDER_REVIEW, APPROVE, REJECT or MERGE.");
  }
  notifications.notify(request.requester, {
    type: "SYSTEM", title: "Your category request", message, link: `${portal(request.requesterRole)}/products`,
  }).catch(() => {});
  return { request: view(await CategoryRequest.findById(request._id)), category };
}

module.exports = { create, mine, forAdmin, review };
