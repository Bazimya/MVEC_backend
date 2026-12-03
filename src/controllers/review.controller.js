const orm = require("../database/orm");
const Review = require("../models/Review");
const Product = require("../models/Product");
const Order = require("../models/Order");
const Notification = require("../models/Notification");
const ratings = require("../services/rating.service");

const REVIEW_TEXT = { min: 5, max: 1000 };

/** The order that lets this person review this product: delivered or shipped, containing it. */
const purchaseOf = (userId, productId) =>
  Order.findOne({ user: userId, "items.product": productId, orderStatus: { $in: ["DELIVERED", "SHIPPED"] } });

/** Review text is optional; when given it is trimmed, stripped of control characters and bounded. */
function cleanReviewText(value) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") return null;
  const text = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").replace(/[ \t]+/g, " ").trim();
  if (text && text.length < REVIEW_TEXT.min) return null;
  if (text.length > REVIEW_TEXT.max) return null;
  return text;
}

// Map DB document -> API row shape the frontend reviews tables expect.
function imageUrl(product) {
  return product?.media?.mainImage || product?.image || null;
}

function mapReview(r) {
  const product = r.product && typeof r.product === "object" ? r.product : null;
  const reviewer = r.user && typeof r.user === "object" ? r.user : null;
  return {
    id: r.publicId || r._id,
    product: product ? product.name : (r.product || null),
    productId: r.product && product ? product._id : r.product,
    productImage: imageUrl(product),
    reviewer: reviewer ? reviewer.Fullname : (r.user || null),
    user: reviewer ? reviewer.Fullname : (r.user || null),
    email: reviewer ? reviewer.email : null,
    rating: r.rating,
    review: r.reviewText,
    comment: r.reviewText,
    status: r.status || "PUBLISHED",
    date: r.createdAt,
    orderId: r.parentOrder,
    isVerifiedPurchase: r.isVerifiedPurchase,
    vendorReply: r.vendorReply?.text || "",
    vendorRepliedAt: r.vendorReply?.repliedAt || null,
  };
}

const populateOpts = [
  { path: "product", select: "name media image vendor" },
  { path: "user", select: "Fullname email" },
];

// @desc    Create a review for a product (only for purchases by the user)
// @route   POST /api/reviews
// @access  Private (any authenticated role)
exports.createReview = async (req, res) => {
  try {
    const { product, reviewText, images } = req.body;
    const userId = req.user._id; // always the signed-in customer: a user id in the body is ignored

    if (!product || req.body.rating === undefined || req.body.rating === null || req.body.rating === "") {
      return res.status(400).json({ message: "Choose a product and a star rating." });
    }
    // A number, or a plain digit from a form field; never something JavaScript would coerce (an array, "5 stars").
    const raw = req.body.rating;
    const rating = typeof raw === "number" ? raw : typeof raw === "string" && /^\s*\d\s*$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ message: "Choose a rating from 1 to 5 stars." });
    }
    const text = cleanReviewText(reviewText);
    if (text === null) {
      return res.status(400).json({ message: `Write ${REVIEW_TEXT.min} to ${REVIEW_TEXT.max} characters, or leave the written review empty.` });
    }
    if (!orm.Types.ObjectId.isValid(product)) {
      return res.status(400).json({ message: "Invalid product id" });
    }

    const productDoc = await Product.findById(product);
    if (!productDoc) {
      return res.status(404).json({ message: "Product not found" });
    }

    // Require a verified purchase: an order containing this product.
    const bought = await purchaseOf(userId, product);

    if (!bought) {
      return res.status(403).json({
        message: "You can only review products you have purchased",
      });
    }

    const existing = await Review.findOne({ user: userId, product });
    if (existing) {
      return res.status(409).json({ message: "You have already reviewed this product" });
    }

    const review = await Review.create({
      user: userId,
      product,
      parentOrder: bought._id,
      rating,
      reviewText: text,
      images: Array.isArray(images) ? images.slice(0, 5) : [],
      isVerifiedPurchase: true,
    });

    await Review.populate(review, populateOpts);
    return res.status(201).json({
      message: "Review submitted",
      review: mapReview(review.toObject()),
    });
  } catch (error) {
    // Two taps at once: the database's one-review-per-order rule caught the second.
    if (error?.name === "SequelizeUniqueConstraintError" || error?.code === 11000) {
      return res.status(409).json({ message: "You have already reviewed this product" });
    }
    console.error("Error creating review:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

// @desc    List reviews for a product
// @route   GET /api/reviews/product/:productId
// @access  Public
exports.listProductReviews = async (req, res) => {
  try {
    const { productId } = req.params;
    if (!orm.Types.ObjectId.isValid(productId)) {
      return res.status(400).json({ message: "Invalid product id" });
    }

    const reviews = await Review.find({ product: productId, status: "PUBLISHED" })
      .populate(populateOpts)
      .sort({ createdAt: -1 });

    const productDoc = await Product.findById(productId).select("name");
    const summary = ratings.summarize(reviews.map((r) => r.rating));

    // Signed-in shoppers also learn whether they already reviewed this product, or may.
    let viewer = { signedIn: false, reviewed: false, canReview: false };
    if (req.user?._id) {
      const mine = reviews.find((r) => String(r.user?._id || r.user) === String(req.user._id))
        || (await Review.findOne({ user: req.user._id, product: productId }));
      const reviewed = Boolean(mine);
      viewer = { signedIn: true, reviewed, canReview: !reviewed && Boolean(await purchaseOf(req.user._id, productId)) };
    }

    return res.status(200).json({
      product: productDoc?.name || null,
      count: summary.count,
      averageRating: summary.count ? summary.average.toFixed(1) : 0, // "4.3", as this endpoint always sent it
      distribution: summary.distribution,
      viewer,
      // Public endpoint: never expose reviewers' email addresses.
      reviews: reviews.map((r) => {
        const row = mapReview(r.toObject());
        delete row.email;
        row.mine = Boolean(req.user?._id) && String(r.user?._id || r.user) === String(req.user._id);
        // "Aline Uwase" -> "Aline U."
        const parts = String(row.reviewer || "").trim().split(/\s+/).filter(Boolean);
        row.reviewer = parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : parts[0] || "Verified buyer";
        row.user = row.reviewer;
        return row;
      }),
    });
  } catch (error) {
    console.error("Error listing product reviews:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

// @desc    List current user's reviews
// @route   GET /api/reviews/mine
// @access  Private (authenticated)
exports.listMyReviews = async (req, res) => {
  try {
    const reviews = await Review.find({ user: req.user._id })
      .populate(populateOpts)
      .sort({ createdAt: -1 });

    return res.status(200).json({
      data: reviews.map((r) => mapReview(r.toObject())),
    });
  } catch (error) {
    console.error("Error listing my reviews:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

// @desc    List reviews for the vendor's own products
// @route   GET /api/reviews/vendor/mine
// @access  Private (vendor)
exports.listVendorReviews = async (req, res) => {
  try {
    const productIds = await Product.find({ vendor: req.user._id }).distinct("_id");
    const reviews = await Review.find({ product: { $in: productIds } })
      .populate(populateOpts)
      .sort({ createdAt: -1 });

    return res.status(200).json({
      data: reviews.map((r) => mapReview(r.toObject())),
    });
  } catch (error) {
    console.error("Error listing vendor reviews:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

// @desc    Admin list all reviews (optional filters)
// @route   GET /api/reviews?product=&user=&status=
// @access  Private (super_admin)
exports.adminListReviews = async (req, res) => {
  try {
    const { product, user, status } = req.query;
    const query = {};
    if (product) query.product = product;
    if (user) query.user = user;
    if (status) query.status = status;

    const reviews = await Review.find(query)
      .populate(populateOpts)
      .sort({ createdAt: -1 });

    return res.status(200).json({
      data: reviews.map((r) => mapReview(r.toObject())),
      meta: { total: reviews.length },
    });
  } catch (error) {
    console.error("Error listing reviews:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

// @desc    Update a review (admin: moderation status; vendor: respond flag)
// @route   PATCH /api/reviews/:id
// @access  Private (super_admin or owning vendor)
exports.updateReview = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, isVerifiedPurchase, reviewText } = req.body;

    const review = await Review.findById(id);
    if (!review) {
      return res.status(404).json({ message: "Review not found" });
    }

    if (req.user.role === "super_admin") {
      if (status !== undefined) {
        const allowed = ["PENDING", "PUBLISHED", "HIDDEN"];
        if (!allowed.includes(status)) {
          return res.status(400).json({ message: "Invalid review status" });
        }
        review.status = status;
      }
      if (isVerifiedPurchase !== undefined) review.isVerifiedPurchase = Boolean(isVerifiedPurchase);
    } else if (req.user.role === "buyer") {
      if (String(review.user) !== String(req.user._id)) {
        return res.status(403).json({ message: "You can only edit your own review" });
      }
      if (reviewText !== undefined) review.reviewText = reviewText;
    } else {
      return res.status(403).json({ message: "Not authorized to update this review" });
    }

    await review.save();
    await Review.populate(review, populateOpts);
    return res.status(200).json({
      message: "Review updated",
      review: mapReview(review.toObject()),
    });
  } catch (error) {
    console.error("Error updating review:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

// @desc    Delete a review (admin only, or buyer own)
// @route   DELETE /api/reviews/:id
// @access  Private
exports.deleteReview = async (req, res) => {
  try {
    const { id } = req.params;
    const review = await Review.findById(id);
    if (!review) {
      return res.status(404).json({ message: "Review not found" });
    }

    const isBuyerOwner = req.user.role === "buyer" && String(review.user) === String(req.user._id);
    const isAdmin = req.user.role === "super_admin";
    if (!isBuyerOwner && !isAdmin) {
      return res.status(403).json({ message: "Not authorized to delete this review" });
    }

    await Review.deleteOne({ _id: id });
    return res.status(200).json({ message: "Review deleted" });
  } catch (error) {
    console.error("Error deleting review:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};

// @desc    Vendor responds to a review on one of their products
// @route   POST /api/reviews/:id/reply
// @access  Private (vendor of the reviewed product)
exports.replyToReview = async (req, res) => {
  try {
    const { id } = req.params;
    const { reply } = req.body;

    if (!reply || !String(reply).trim()) {
      return res.status(400).json({ message: "Reply text is required" });
    }

    const review = await Review.findById(id).populate(populateOpts);
    if (!review) {
      return res.status(404).json({ message: "Review not found" });
    }

    // Only the vendor who owns the reviewed product (or admin) may reply.
    const productDoc =
      review.product && typeof review.product === "object" ? review.product : await Product.findById(review.product);
    const isVendor =
      req.user.role === "vendor" &&
      productDoc &&
      String(productDoc.vendor) === String(req.user._id);
    const isAdmin = req.user.role === "super_admin";

    if (!isVendor && !isAdmin) {
      return res.status(403).json({ message: "You can only reply to reviews of your own products" });
    }

    const firstReply = !review.vendorReply?.text;
    review.vendorReply = {
      text: String(reply).trim(),
      repliedAt: new Date(),
    };
    await review.save();
    await Review.populate(review, populateOpts);

    // Let the buyer know the seller answered (first reply only).
    if (firstReply && review.user?._id) {
      Notification.create({
        recipient: review.user._id, type: "REVIEW", title: "The seller replied to your review",
        message: `${productDoc?.name || "The seller"}: “${String(reply).trim().slice(0, 140)}”`,
        reference: String(productDoc?._id || ""),
      }).catch(() => {});
    }

    return res.status(200).json({
      message: "Reply submitted",
      review: mapReview(review.toObject()),
    });
  } catch (error) {
    console.error("Error replying to review:", error);
    return res.status(500).json({ message: "Internal server error" });
  }
};
