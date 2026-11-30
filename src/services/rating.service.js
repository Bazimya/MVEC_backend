// Product ratings come from real reviews and nothing else: a product's average and review count
// are worked out from its PUBLISHED reviews each time (nothing is stored on the product, so they
// can never disagree with the reviews). Hidden or pending reviews never count.
const Review = require("../models/Review");

const idOf = (v) => String(v?._id || v?.id || v || "");
const STARS = [1, 2, 3, 4, 5];
const oneDecimal = (n) => Math.round(n * 10) / 10;

/** { average, count, distribution: { 1: n, … 5: n } } from a list of whole-star ratings. */
function summarize(ratings) {
  const distribution = Object.fromEntries(STARS.map((s) => [s, 0]));
  let sum = 0;
  let count = 0;
  for (const raw of ratings) {
    const rating = Number(raw);
    if (!STARS.includes(rating)) continue;
    distribution[rating] += 1;
    sum += rating;
    count += 1;
  }
  return { average: count ? oneDecimal(sum / count) : 0, count, distribution };
}

/** One product's rating summary. */
async function summaryFor(productId) {
  const rows = await Review.find({ product: idOf(productId), status: "PUBLISHED" }).select("rating").lean();
  return summarize(rows.map((r) => r.rating));
}

/**
 * Adds `averageRating` (0 when nobody has rated it) and `reviewCount` to product API objects,
 * for any number of products, with one grouped query. Both clients read these fields for cards.
 */
async function attach(products) {
  const list = (Array.isArray(products) ? products : [products]).filter(Boolean);
  const ids = [...new Set(list.map((p) => idOf(p._id || p.id)).filter(Boolean))];
  if (!ids.length) return products;
  const rows = await Review.aggregate([
    { $match: { product: { $in: ids }, status: "PUBLISHED" } },
    { $group: { _id: "$product", count: { $sum: 1 }, total: { $sum: "$rating" } } },
  ]);
  const byProduct = new Map(rows.map((r) => [idOf(r._id), r]));
  for (const p of list) {
    const row = byProduct.get(idOf(p._id || p.id));
    const count = Number(row?.count) || 0;
    p.reviewCount = count;
    p.averageRating = count ? oneDecimal((Number(row.total) || 0) / count) : 0;
  }
  return products;
}

module.exports = { summarize, summaryFor, attach };
