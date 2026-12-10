// Phase 4 tables: shipping, promotions, reviews, monetization, messaging,
// suppliers, support, disputes, affiliates, wholesale.
const crypto = require("crypto");
const { ref, str, text, int, num, money, bool, date, en, json } = require("./fields");

const ROLES = ["buyer", "vendor", "supplier", "affiliate", "super_admin", "developer"];
const PAYMENT_METHODS = ["MTN_MOMO", "AIRTEL_MONEY", "BANK_TRANSFER"];
const slugify = (s) => String(s).trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");

// Same renewal rule as the Mongoose subscription pre-save hooks.
const subscriptionHook = (prefix, skipFree) => async (row) => {
  if (!row.publicId) row.publicId = `${prefix}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  if (!row.startDate) row.startDate = new Date();
  if (row.status === "ACTIVE" && !row.renewalDate && !(skipFree && row.billingCycle === "FREE")) {
    const renewal = new Date(row.startDate);
    if (row.billingCycle === "YEARLY") renewal.setFullYear(renewal.getFullYear() + 1);
    else if (row.billingCycle === "MONTHLY") renewal.setMonth(renewal.getMonth() + 1);
    row.renewalDate = renewal;
  }
};
const subscription = (owner, prefix, model, table, collection, skipFree) => ({
  model, table, collection,
  hooks: { beforeSave: subscriptionHook(prefix, skipFree) },
  fields: {
    publicId: str({ len: 32, unique: true }),
    [owner]: ref("users", { required: true, unique: true, onDelete: "CASCADE" }),
    plan: en(["FREE", "PREMIUM"], { default: "FREE", required: true }),
    status: en(["ACTIVE", "CANCELLED", "EXPIRED"], { default: "ACTIVE", required: true }),
    price: money({ required: true, default: 0 }),
    billingCycle: en(["FREE", "MONTHLY", "YEARLY"], { default: "FREE", required: true }),
    startDate: date(),
    renewalDate: date(),
    autoRenew: bool(true),
    lastPaymentId: str({ len: 24 }), // payment that last activated/extended the plan (idempotency)
  },
});
const affiliateAccountDetails = {
  "accountDetails.phoneNumber": str({ len: 30, default: "" }),
  "accountDetails.accountName": str({ len: 150, default: "" }),
  "accountDetails.bankName": str({ len: 120, default: "" }),
  "accountDetails.accountNumber": str({ len: 60, default: "" }),
};

module.exports = [
  {
    model: "ShippingZone", table: "shipping_zones", collection: "shippingzones", publicId: "MVEC-ZONE",
    fields: {
      publicId: str({ len: 32, unique: true }),
      store: ref("stores", { index: true }),
      vendor: ref("users", { index: true, onDelete: "CASCADE" }),
      name: str({ len: 150, required: true }),
      countries: json(["Rwanda"]),
      provinces: json([]),
      districts: json([]),
      postalCodes: json([]),
      fee: money({ required: true, default: 0 }),
      expressFee: money(),
      pickupFee: money({ required: true, default: 0 }),
      freeOverAmount: money({ required: true, default: 0 }),
      eta: str({ len: 60, default: "1–3 days" }),
      methods: json(["STANDARD"]),
      status: en(["ACTIVE", "PAUSED"], { default: "ACTIVE", required: true, index: true }),
    },
  },
  {
    model: "Promotion", table: "promotions", collection: "promotions", publicId: "MVEC-PRM",
    fields: {
      publicId: str({ len: 32, unique: true }),
      store: ref("stores"),
      vendor: ref("users", { index: true, onDelete: "CASCADE" }),
      product: ref("products"),
      category: ref("categories"),
      name: str({ len: 150, required: true }),
      code: str({ len: 60, required: true, uppercase: true, index: true }),
      type: en(["PERCENT", "FIXED", "FREE_SHIPPING"], { default: "PERCENT", required: true }),
      value: money({ required: true, default: 0 }),
      status: en(["DRAFT", "SCHEDULED", "ACTIVE", "PAUSED", "EXPIRED", "CANCELLED"], { default: "DRAFT", required: true, index: true }),
      startsAt: date(),
      endsAt: date(),
      usageLimit: int(),
      usedCount: int({ required: true, default: 0 }),
      minOrderAmount: money({ required: true, default: 0 }),
      createdBy: ref("users", { required: true, fk: false }),
    },
  },
  {
    model: "Review", table: "reviews", collection: "reviews",
    indexes: [{ fields: ["userId", "productId", "parentOrderId"], unique: true }],
    fields: {
      user: ref("users", { required: true, onDelete: "CASCADE" }),
      product: ref("products", { required: true, index: true, onDelete: "CASCADE" }),
      parentOrder: ref("orders", { required: true, fk: false }),
      rating: int({ required: true }),
      reviewText: text(),
      images: json([]),
      status: en(["PENDING", "PUBLISHED", "HIDDEN"], { default: "PUBLISHED", required: true }),
      isVerifiedPurchase: bool(true),
      "vendorReply.text": text({ apiDefault: "" }),
      "vendorReply.repliedAt": date(),
    },
  },
  {
    model: "Advertisement", table: "advertisements", collection: "advertisements", publicId: "MVEC-AD",
    fields: {
      publicId: str({ len: 32, unique: true }),
      vendor: ref("vendors", { required: true, index: true, onDelete: "CASCADE" }), // Vendor profile id
      product: str({ required: true }),
      productId: { type: "ref", ref: "products", column: "productRefId" },
      placement: en(["HOMEPAGE_HERO", "CATEGORY_BANNER", "SEARCH_RESULTS", "FEATURED", "PROMOTION"], { default: "SEARCH_RESULTS", required: true }),
      budget: money({ required: true }),
      startDate: date(),
      endDate: date(),
      status: en(["PENDING", "ACTIVE", "PAUSED", "REJECTED", "COMPLETED"], { default: "PENDING", required: true, index: true }),
      impressions: int({ required: true, default: 0 }),
      clicks: int({ required: true, default: 0 }),
      spent: money({ required: true, default: 0 }),
      refunded: money({ required: true, default: 0 }),
      rejectionReason: str({ len: 500, default: "" }),
    },
  },
  subscription("vendor", "MVEC-SUB", "Subscription", "subscriptions", "subscriptions", false),
  subscription("buyer", "MVEC-BSUB", "BuyerSubscription", "buyer_subscriptions", "buyersubscriptions", true),
  {
    // Marketplace-wide settings an admin can change (commission shares,
    // provider fee payer…). One row per key; read through services/commission.service.js.
    model: "PlatformSetting", table: "platform_settings", collection: "platformsettings",
    fields: {
      settingKey: str({ len: 80, required: true, unique: true }),
      value: json(null),
      updatedBy: ref("users", { fk: false }),
    },
  },
  {
    // Every change an administrator makes (verify, suspend, refund, approve…),
    // written automatically by middleware/adminAudit.js.
    model: "AuditLog", table: "audit_logs", collection: "auditlogs", timestamps: "createdAt",
    indexes: [{ fields: ["createdAt"] }, { fields: ["targetType", "targetId"] }],
    fields: {
      actor: ref("users", { fk: false, index: true }),
      actorName: str({ len: 150, default: "" }),
      action: str({ len: 200, required: true }),
      method: str({ len: 10, default: "" }),
      path: str({ len: 300, default: "" }),
      targetType: str({ len: 60, default: "" }),
      targetId: str({ len: 60, default: "" }),
      statusCode: int({ default: 200 }),
      detail: json(null),
      ip: str({ len: 60, default: "" }),
    },
  },
  {
    model: "Notification", table: "notifications", collection: "notifications",
    indexes: [{ fields: ["recipientId", "isRead", "createdAt"] }],
    fields: {
      recipient: ref("users", { required: true, onDelete: "CASCADE" }),
      type: en(["ORDER", "DELIVERY", "PAYMENT", "PAYOUT", "STOCK", "REVIEW", "MESSAGE", "SUBSCRIPTION", "ADMIN", "SYSTEM"], { default: "SYSTEM", required: true }),
      title: str({ required: true }),
      message: text({ apiDefault: "" }),
      reference: str({ default: "" }),
      link: str({ len: 500, default: "" }),
      channel: en(["IN_APP", "SMS", "PUSH", "EMAIL"], { default: "IN_APP", required: true }),
      isRead: bool(false),
      readAt: date(),
    },
  },
  {
    model: "Conversation", table: "conversations", collection: "conversations",
    fields: {
      participants: json([], { ref: "users", array: true }), // user ids; queried with JSON_CONTAINS
      subject: str({ default: "" }),
      lastMessage: text({ apiDefault: "" }),
      lastMessageAt: date(),
    },
  },
  {
    model: "Message", table: "messages", collection: "messages",
    indexes: [{ fields: ["conversationId", "createdAt"] }],
    fields: {
      conversation: ref("conversations", { required: true, onDelete: "CASCADE" }),
      sender: ref("users", { required: true, fk: false }),
      content: text({ required: true }),
      attachments: json([]),
      readBy: json([], { ref: "users", array: true }),
    },
  },
  {
    model: "Supplier", table: "suppliers", collection: "suppliers",
    hooks: {
      async beforeSave(row) {
        if (!row.publicId) row.publicId = `MVEC-SUP-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
        if (row.changed("businessName") || !row.slug) {
          const Model = row.constructor;
          const base = slugify(row.businessName);
          let candidate = `${base}-${crypto.randomBytes(3).toString("hex")}`;
          for (let i = 0; i < 5 && (await Model.count({ where: { slug: candidate } })); i++) candidate = `${base}-${crypto.randomBytes(3).toString("hex")}`;
          row.slug = candidate;
        }
      },
    },
    fields: {
      publicId: str({ len: 32, unique: true }),
      user: ref("users", { required: true, unique: true, onDelete: "CASCADE" }),
      businessName: str({ len: 150, required: true }),
      slug: str({ len: 190, unique: true }),
      logoUrl: str({ len: 500 }),
      description: text({ apiDefault: "" }),
      phone: str({ len: 30, required: true }),
      email: str({ len: 190, required: true, lowercase: true }),
      category: str({ len: 120, default: "" }),
      verificationStatus: en(["UNVERIFIED", "PENDING", "VERIFIED", "REJECTED"], { default: "UNVERIFIED", required: true }),
      verificationNote: str({ len: 500, default: "" }),
      // Private ID / business papers for Ikiguzi's review: [{ kind, url, name, uploadedAt }]
      documents: json([]),
      ratingAvg: num({ required: true, default: 0 }),
      status: en(["ACTIVE", "SUSPENDED", "BLOCKED", "UNDER_REVIEW"], { default: "ACTIVE", required: true }),
      location: json(null),
    },
  },
  {
    model: "SupportCase", table: "support_cases", collection: "supportcases",
    fields: {
      ticketNumber: str({ len: 60, required: true, unique: true }),
      openedBy: ref("users", { required: true, index: true, onDelete: "CASCADE" }),
      subject: str({ required: true }),
      category: en(["ORDER", "PAYMENT", "ACCOUNT", "VENDOR_ONBOARDING", "TECHNICAL", "OTHER"], { default: "OTHER", required: true }),
      priority: en(["LOW", "MEDIUM", "HIGH", "URGENT"], { default: "MEDIUM", required: true }),
      status: en(["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"], { default: "OPEN", required: true, index: true }),
      description: text({ required: true }),
      assignedTo: ref("users", { fk: false }),
    },
    children: {
      comments: {
        model: "SupportCaseComment", table: "support_case_comments", parentKey: "supportCaseId", timestamps: true,
        fields: {
          author: ref("users", { required: true, fk: false }),
          message: text({ required: true }),
          attachments: json([]),
          createdAt: date(),
          updatedAt: date(),
        },
      },
    },
  },
  {
    model: "Translation", table: "translations", collection: "translations",
    fields: {
      key: str({ len: 190, required: true, unique: true }),
      module: str({ len: 80, default: "common", index: true }),
      "translations.en": text({ required: true }),
      "translations.rw": text({ required: true }),
      "translations.fr": text({ required: true }),
      isApproved: bool(true),
    },
  },
  {
    model: "AbuseReport", table: "abuse_reports", collection: "abusereports",
    fields: {
      reportNumber: str({ len: 60, unique: true }),
      reporter: ref("users", { required: true, fk: false }),
      targetUser: ref("users", { required: true, fk: false, index: true }),
      targetStore: ref("stores", { fk: false }),
      targetRole: en(ROLES),
      relatedOrder: ref("orders", { fk: false }),
      reasonCategory: en(["FRAUDULENT_ACTIVITY", "HARASSMENT_OR_ABUSE", "NON_COMPLIANT_PRODUCT_OR_ORDER", "OTHER_POLICY_VIOLATION"], { required: true }),
      description: text({ required: true }),
      evidenceUrls: json([]),
      incidentDate: date(),
      status: en(["INVESTIGATE", "PENDING", "RESOLVED", "REJECTED"], { default: "PENDING", required: true, index: true }),
      adminNotes: text({ apiDefault: "" }),
      resolvedAt: date(),
    },
  },
  {
    model: "Dispute", table: "disputes", collection: "disputes",
    fields: {
      disputeNumber: str({ len: 60, required: true, unique: true }),
      order: ref("orders", { required: true, index: true, fk: false }),
      raisedBy: ref("users", { required: true, fk: false }),
      vendor: ref("users", { required: true, fk: false, index: true }),
      reason: en(["ITEM_NOT_RECEIVED", "DAMAGED_GOODS", "WRONG_ITEM", "INCOMPLETE_ORDER", "SLA_BREACH", "OTHER"], { required: true }),
      description: text({ required: true }),
      status: en(["OPEN", "UNDER_REVIEW", "EVIDENCE_SUBMITTED", "RESOLVED_BUYER_REFUNDED", "RESOLVED_VENDOR_RELEASED", "RESOLVED_SPLIT", "REJECTED", "WITHDRAWN"], { default: "OPEN", required: true, index: true }),
      disputedAmount: money({ required: true }),
      respondBy: date(), // the seller's deadline to respond before Ikiguzi steps in
      offerAmount: money(),
      offerNote: text(),
      offerStatus: en(["PENDING", "ACCEPTED", "DECLINED"]),
      offeredAt: date(),
      escalatedAt: date(),
      escalationReason: str({ len: 300 }),
      closedAt: date(),
      "arbitrationDecision.decision": en(["REFUND_BUYER", "RELEASE_TO_VENDOR", "SPLIT_SETTLEMENT"]),
      "arbitrationDecision.buyerRefundAmount": money({ default: 0 }),
      "arbitrationDecision.vendorReleaseAmount": money({ default: 0 }),
      "arbitrationDecision.arbitratedBy": ref("users", { fk: false }),
      "arbitrationDecision.notes": text(),
      "arbitrationDecision.decidedAt": date(),
    },
  },
  {
    model: "DisputeEvidence", table: "dispute_evidences", collection: "disputeevidences",
    fields: {
      dispute: ref("disputes", { required: true, index: true, onDelete: "CASCADE" }),
      submittedBy: ref("users", { required: true, fk: false }),
      senderRole: en(["buyer", "vendor", "super_admin", "system"], { required: true }),
      message: text(),
      attachments: json([]), // [{ fileUrl, fileType, fileName }]
    },
  },
  {
    model: "AffiliateAccount", table: "affiliate_accounts", collection: "affiliateaccounts",
    fields: {
      affiliateUser: ref("users", { required: true, unique: true, onDelete: "CASCADE" }),
      referralCode: str({ len: 60, unique: true }),
      displayName: str({ len: 150, default: "" }),
      bio: text({ apiDefault: "" }),
      website: str({ len: 300, default: "" }),
      country: str({ len: 80, default: "Rwanda" }),
      commissionRate: num({ required: true, default: 0 }),
      paymentMethod: en(PAYMENT_METHODS, { default: "MTN_MOMO", required: true }),
      ...affiliateAccountDetails,
      "verification.status": en(["UNVERIFIED", "PENDING", "UNDER_REVIEW", "VERIFIED", "REJECTED"], { default: "UNVERIFIED", required: true }),
      "verification.submittedAt": date(),
      "verification.reviewedAt": date(),
      "verification.notes": text({ apiDefault: "" }),
      "verification.documents": json([]),
      "preferences.defaultPayoutMethod": str({ len: 40, default: "MTN_MOMO" }),
      "preferences.emailNotifications": bool(true),
      "preferences.pushNotifications": bool(true),
      "preferences.payoutAlerts": bool(true),
      "preferences.marketingEmails": bool(false),
      "preferences.language": str({ len: 40, default: "English" }),
      "preferences.themeMode": str({ len: 20 }),
    },
  },
  {
    model: "AffiliateCampaign", table: "affiliate_campaigns", collection: "affiliatecampaigns",
    fields: {
      campaignCode: str({ len: 60, required: true, unique: true }),
      name: str({ len: 150, required: true }),
      description: text({ apiDefault: "" }),
      banner: str({ len: 500, default: "" }),
      commissionRate: num({ required: true, default: 0 }),
      status: en(["ACTIVE", "PAUSED", "EXPIRED"], { default: "ACTIVE", required: true, index: true }),
      startsAt: date(),
      endsAt: date(),
      products: json([], { ref: "products", array: true }), // product ids
    },
    children: {
      members: {
        model: "AffiliateCampaignMember", table: "affiliate_campaign_members", parentKey: "campaignId", noId: true,
        fields: {
          affiliateUser: ref("users", { required: true, fk: false, index: true }),
          joinedAt: date(),
        },
      },
    },
  },
  {
    model: "AffiliateClick", table: "affiliate_clicks", collection: "affiliateclicks", timestamps: "createdAt",
    indexes: [{ fields: ["affiliateUserId", "createdAt"] }],
    fields: {
      affiliateUser: ref("users", { required: true, fk: false }),
      link: ref("affiliate_links", { fk: false, index: true }),
      affiliateCode: str({ len: 60, default: "", index: true }),
      buyerUser: ref("users", { fk: false }),
      product: ref("products", { fk: false, index: true }),
      visitorId: str({ len: 120, default: "", index: true }),
      visitorIp: str({ len: 64, default: "" }),
    },
  },
  {
    // Last affiliate click per visitor and product (drives order attribution).
    model: "AffiliateAttribution", table: "affiliate_attributions", collection: "affiliateattributions",
    indexes: [{ fields: ["visitorId", "productId"], unique: true }],
    fields: {
      visitorId: str({ len: 120, required: true }),
      product: ref("products", { required: true, fk: false }),
      link: ref("affiliate_links", { required: true, fk: false }),
      affiliateUser: ref("users", { required: true, fk: false, index: true }),
      affiliateCode: str({ len: 60, required: true }),
      clickedAt: date({ required: true }),
    },
  },
  {
    model: "AffiliateLink", table: "affiliate_links", collection: "affiliatelinks",
    fields: {
      affiliateCode: str({ len: 60, required: true, unique: true }),
      affiliateUser: ref("users", { required: true, index: true, onDelete: "CASCADE" }),
      targetProduct: ref("products", { fk: false }),
      campaign: ref("affiliate_campaigns", { fk: false, index: true }),
      label: str({ default: "" }),
      lastClickedAt: date(),
      clickCount: int({ required: true, default: 0 }),
      conversionCount: int({ required: true, default: 0 }),
      isActive: bool(true),
      status: en(["ACTIVE", "TERMINATED"], { default: "ACTIVE", required: true, index: true }),
      terminatedAt: date(),
    },
  },
  {
    model: "AffiliatePayout", table: "affiliate_payouts", collection: "affiliatepayouts",
    fields: {
      payoutNumber: str({ len: 60, required: true, unique: true }),
      affiliateUser: ref("users", { required: true, index: true, onDelete: "CASCADE" }),
      amount: money({ required: true }),
      paymentMethod: en(PAYMENT_METHODS, { required: true }),
      "accountDetails.phoneNumber": str({ len: 30 }),
      "accountDetails.accountName": str({ len: 150 }),
      "accountDetails.bankName": str({ len: 120 }),
      "accountDetails.accountNumber": str({ len: 60 }),
      status: en(["PENDING", "APPROVED", "PROCESSING", "COMPLETED", "REJECTED"], { default: "PENDING", required: true, index: true }),
      approvedBy: ref("users", { fk: false }),
      transactionReference: str({ len: 120 }),
      rejectionReason: str({ len: 500 }),
    },
  },
  {
    model: "AffiliateWallet", table: "affiliate_wallets", collection: "affiliatewallets",
    fields: {
      affiliateUser: ref("users", { required: true, unique: true, onDelete: "CASCADE" }),
      pendingBalance: money({ required: true, default: 0 }),
      availableBalance: money({ required: true, default: 0 }),
      totalWithdrawn: money({ required: true, default: 0 }),
    },
  },
  {
    model: "ConversionAudit", table: "conversion_audits", collection: "conversionaudits",
    indexes: [{ fields: ["affiliateUserId", "convertedAt"] }, { fields: ["orderId", "orderItemId"], unique: true }],
    fields: {
      orderItemId: { type: "ref", ref: "order_items", fk: false, column: "orderItemId" },
      settlement: ref("settlements", { fk: false }),
      buyer: ref("users", { fk: false }),
      quantity: int({ required: true, default: 1 }),
      clickedAt: date(),
      reversedAmount: money({ required: true, default: 0 }),
      unrecoveredAmount: money({ required: true, default: 0 }),
      approvedAt: date(),
      affiliateUser: ref("users", { required: true, fk: false }),
      link: ref("affiliate_links", { fk: false }),
      targetProduct: ref("products", { fk: false }),
      order: ref("orders", { fk: false, index: true }),
      referralCode: str({ len: 60, default: "" }),
      conversionValue: money({ required: true, default: 0 }),
      commissionEarned: money({ required: true, default: 0 }),
      status: en(["PENDING", "APPROVED", "PAID", "REJECTED", "REVERSED"], { default: "PENDING", required: true, index: true }),
      convertedAt: date(),
    },
    children: {
      // Commission clawed back after a refund or cancellation.
      reversals: {
        model: "ConversionReversal", table: "conversion_reversals", parentKey: "conversionAuditId",
        fields: {
          key: str({ len: 120, required: true }),
          amount: money({ required: true }),
          reason: str({ len: 300, default: "" }),
          at: date({ default: "now" }),
        },
      },
    },
  },
  {
    model: "SupplierReview", table: "supplier_reviews", collection: "supplierreviews",
    indexes: [{ fields: ["supplierId", "vendorId", "wholesaleOrderId"], unique: true }, { fields: ["supplierId", "createdAt"] }],
    fields: {
      supplier: ref("suppliers", { required: true, fk: false }),
      vendor: ref("users", { required: true, fk: false }),
      wholesaleOrder: ref("wholesale_orders", { required: true, fk: false }),
      rating: num({ required: true }),
      comment: text({ apiDefault: "" }),
      reply: text({ apiDefault: "" }),
    },
  },
  {
    model: "SupplierSupplyRequest", table: "supplier_supply_requests", collection: "suppliersupplyrequests",
    indexes: [{ fields: ["supplierId", "createdAt"] }],
    fields: {
      supplier: ref("suppliers", { required: true, fk: false, index: true }),
      reference: str({ len: 60, required: true, unique: true }),
      neededBy: date({ required: true }),
      note: text({ apiDefault: "" }),
      status: en(["SUBMITTED", "UNDER_REVIEW", "APPROVED", "SOURCING", "IN_TRANSIT", "RECEIVED", "REJECTED", "CANCELLED"], { default: "SUBMITTED", required: true, index: true }),
      decision: text({ apiDefault: "" }),
    },
    children: {
      lines: {
        model: "SupplierSupplyRequestLine", table: "supplier_supply_request_lines", parentKey: "supplyRequestId",
        fields: {
          product: str({ len: 200, required: true }),
          category: str({ len: 120, default: "General" }),
          units: num({ required: true }),
          unit: str({ len: 40, required: true }),
          unitPrice: money({ required: true }),
          note: str({ len: 500, default: "" }),
        },
      },
      events: {
        model: "SupplierSupplyRequestEvent", table: "supplier_supply_request_events", parentKey: "supplyRequestId",
        fields: {
          at: date({ default: "now" }),
          title: str({ len: 200, required: true }),
          detail: text({ apiDefault: "" }),
        },
      },
    },
  },
  {
    model: "SupplierTeamMember", table: "supplier_team_members", collection: "supplierteammembers",
    indexes: [{ fields: ["supplierId", "createdAt"] }],
    fields: {
      supplier: ref("suppliers", { required: true, fk: false, index: true }),
      user: ref("users", { fk: false, index: true }),
      fullName: str({ len: 150, required: true }),
      phone: str({ len: 30, required: true }),
      email: str({ len: 190, default: "" }),
      role: en(["OPERATIONS", "WAREHOUSE", "FULFILMENT", "FINANCE", "VIEWER"], { default: "VIEWER", required: true }),
      status: en(["ACTIVE", "INVITED", "SUSPENDED"], { default: "ACTIVE", required: true }),
      note: str({ len: 500, default: "" }),
      // Access keys (services/supplierAccess.service.js). Null: the role's preset.
      permissions: json(null),
      lastActiveAt: date(),
    },
  },
  {
    // What happens on a supplier's team: team changes (by the owner or a team
    // manager) and every change a team member makes. Scoped by supplier.
    model: "SupplierTeamActivity", table: "supplier_team_activities", collection: "supplierteamactivities",
    indexes: [{ fields: ["supplierId", "createdAt"] }, { fields: ["memberId", "createdAt"] }],
    fields: {
      supplier: ref("suppliers", { required: true, onDelete: "CASCADE" }),
      user: ref("users", { required: true, fk: false }),               // who acted (owner or staff)
      actorMember: ref("supplier_team_members", { fk: false }),        // set when a staff member acted
      member: ref("supplier_team_members", { fk: false }),             // the member it is about
      action: str({ len: 150, required: true }),
      detail: str({ len: 300, default: "" }),
      method: str({ len: 10, default: "" }),
      path: str({ len: 300, default: "" }),
    },
  },
  {
    model: "SellerCharge", table: "seller_charges", collection: "sellercharges",
    indexes: [{ fields: ["vendorId", "createdAt"] }],
    fields: {
      vendor: ref("users", { required: true, onDelete: "CASCADE" }),
      type: en(["SUBSCRIPTION", "ADVERTISING", "ADJUSTMENT"], { required: true }),
      amount: money({ required: true }),
      reference: str({ len: 120, default: "" }),
      description: str({ len: 300, default: "" }),
      status: en(["CHARGED", "REFUNDED"], { default: "CHARGED", required: true }),
    },
  },
  {
    model: "StaffActivity", table: "staff_activities", collection: "staffactivities",
    indexes: [{ fields: ["vendorId", "createdAt"] }],
    fields: {
      vendor: ref("users", { required: true, onDelete: "CASCADE" }), // store owner
      user: ref("users", { required: true, fk: false }),             // staff member who acted
      staff: ref("staff", { fk: false }),
      action: str({ len: 150, required: true }),
      method: str({ len: 10, required: true }),
      path: str({ len: 300, required: true }),
      statusCode: int({ required: true, default: 200 }),
    },
  },
  {
    // Restricts an administrator (a `super_admin` user). An admin with no row
    // here, or with roleKey SUPER_ADMIN, has full access, so every admin that
    // existed before this table keeps working. See services/adminAccess.service.js.
    model: "AdminMember", table: "admin_members", collection: "adminmembers",
    fields: {
      user: ref("users", { required: true, unique: true, onDelete: "CASCADE" }),
      roleKey: str({ len: 40, required: true, default: "CUSTOM" }),
      roleName: str({ len: 80, default: "" }),
      permissions: json([]),
      status: en(["ACTIVE", "SUSPENDED"], { default: "ACTIVE", required: true }),
      lastActiveAt: date(),
      createdBy: ref("users", { fk: false }),
      updatedBy: ref("users", { fk: false }),
    },
  },
  {
    // A supplier's store (warehouse, depot, branch). Same idea as a vendor
    // store: one is primary, products without a store belong to it.
    model: "SupplierStore", table: "supplier_stores", collection: "supplierstores",
    indexes: [{ fields: ["supplierId", "isPrimary"] }],
    hooks: {
      async beforeSave(row) {
        if (row.changed("storeName") || !row.slug) {
          const Model = row.constructor;
          const base = slugify(row.storeName) || "store";
          let candidate = base;
          for (let i = 0; i < 5 && (await Model.count({ where: { slug: candidate } })); i++) candidate = `${base}-${crypto.randomBytes(3).toString("hex")}`;
          row.slug = candidate;
        }
      },
    },
    fields: {
      supplier: ref("suppliers", { required: true, fk: false }),
      isPrimary: bool(false),
      storeName: str({ len: 150, required: true }),
      slug: str({ len: 190, unique: true }),
      logo: str({ len: 500, default: "" }),
      description: text({ apiDefault: "" }),
      businessCategory: str({ len: 120, default: "General" }),
      contactEmail: str({ len: 190, required: true, lowercase: true }),
      contactPhone: str({ len: 30, required: true }),
      "address.city": str({ len: 120, default: "Kigali" }),
      businessAddress: str({ len: 255, default: "" }),
      status: en(["ACTIVE", "CLOSED"], { default: "ACTIVE", required: true }),
      // Where riders collect parcels; copied to the supplier's buyer-facing shop.
      pickupLat: num(),
      pickupLng: num(),
      riderDelivery: bool(true),
    },
  },
  {
    model: "WholesaleProduct", table: "wholesale_products", collection: "wholesaleproducts",
    hooks: {
      beforeValidate(row) {
        if (row.stockQuantity <= 0 && row.status !== "ARCHIVED") row.status = "OUT_OF_STOCK";
      },
    },
    fields: {
      supplier: ref("suppliers", { required: true, index: true, fk: false }),
      store: ref("supplier_stores", { index: true, fk: false }), // empty = the supplier's primary store
      // The marketplace listing buyers see once the supplier publishes it.
      retailProduct: ref("products", { fk: false }),
      name: str({ required: true }),
      shortDescription: str({ len: 500, default: "" }),
      category: str({ len: 120, default: "General" }),
      unit: str({ len: 40, default: "piece" }),
      wholesalePrice: money({ required: true }),
      retailPrice: money({ required: true, default: 0 }),
      moq: int({ required: true, default: 1 }),
      stockQuantity: int({ required: true, default: 0 }),
      lowStockThreshold: int({ required: true, default: 10 }),
      bulkDiscount: num({ required: true, default: 0 }),
      "media.mainImage": str({ len: 1000, default: "" }),
      "media.gallery": json([]),
      status: en(["ACTIVE", "OUT_OF_STOCK", "ARCHIVED"], { default: "ACTIVE", required: true, index: true }),
    },
  },
  {
    model: "WholesaleOrder", table: "wholesale_orders", collection: "wholesaleorders",
    hidden: ["deliveryOtp"], // select:false in Mongoose
    fields: {
      orderNumber: str({ len: 60, required: true, unique: true }),
      vendor: ref("users", { required: true, index: true, fk: false }),
      supplier: ref("users", { required: true, index: true, fk: false }),
      totalAmount: money({ required: true }),
      status: en(["PENDING_PAYMENT", "ESCROW_HELD", "SHIPPED", "DELIVERED", "CONFIRMED_RELEASED", "DISPUTED", "CANCELLED"], { default: "PENDING_PAYMENT", required: true, index: true }),
      deliveryOtp: str({ len: 12 }),
      shippedAt: date(),
      deliveredAt: date(),
      confirmedAt: date(),
      paidAt: date(),
      // Set when the order came from an accepted quote (no catalog products).
      quote: ref("quotes", { fk: false }),
      category: str({ len: 120, default: "" }),
      stockReserved: bool(false),
      // The vendor store that receives the goods (empty = the primary store),
      // and when they were added to its inventory (on completion).
      store: ref("stores", { fk: false }),
      stockedAt: date(),
      cancelledBy: str({ len: 20, default: "" }),
      cancelReason: str({ len: 300, default: "" }),
      disputeReason: text({ apiDefault: "" }),
    },
    children: {
      items: {
        model: "WholesaleOrderItem", table: "wholesale_order_items", parentKey: "wholesaleOrderId",
        fields: {
          product: ref("wholesale_products", { fk: false }), // empty for quoted items
          unit: str({ len: 40, default: "piece" }),
          productName: str({ required: true }),
          unitPrice: money({ required: true }),
          quantity: int({ required: true }),
          moq: int({ required: true }),
        },
      },
    },
  },
  {
    // A vendor asks suppliers for goods: "50 bags of rice by Friday".
    model: "QuoteRequest", table: "quote_requests", collection: "quoterequests",
    indexes: [{ fields: ["status", "neededBy"] }],
    fields: {
      reference: str({ len: 40, required: true, unique: true }),
      vendor: ref("users", { required: true, index: true, fk: false }),
      category: str({ len: 120, required: true, index: true }),
      lines: json([]), // [{ product, units, unit, targetPrice }]
      neededBy: date({ required: true }),
      deliverTo: str({ len: 200, default: "" }),
      note: text({ apiDefault: "" }),
      status: en(["OPEN", "AWARDED", "CANCELLED", "EXPIRED"], { default: "OPEN", required: true, index: true }),
      acceptedQuote: ref("quotes", { fk: false }),
      wholesaleOrder: ref("wholesale_orders", { fk: false }),
    },
  },
  {
    // A supplier's offer for one quote request.
    model: "Quote", table: "quotes", collection: "quotes",
    indexes: [{ fields: ["requestId", "supplierId"], unique: true }],
    fields: {
      request: ref("quote_requests", { required: true, index: true, fk: false }),
      supplier: ref("users", { required: true, index: true, fk: false }), // supplier owner account
      lines: json([]), // [{ product, units, unit, unitPrice }]
      totalAmount: money({ required: true, default: 0 }),
      deliveryDays: int({ required: true, default: 1 }),
      note: text({ apiDefault: "" }),
      validUntil: date(),
      status: en(["SUBMITTED", "ACCEPTED", "DECLINED", "WITHDRAWN"], { default: "SUBMITTED", required: true, index: true }),
    },
  },
  {
    // Phones and browsers that receive push notifications (FCM tokens).
    model: "DeviceToken", table: "device_tokens", collection: "devicetokens",
    fields: {
      user: ref("users", { required: true, index: true, onDelete: "CASCADE" }),
      token: str({ len: 500, required: true, unique: true }),
      platform: en(["ANDROID", "IOS", "WEB"], { default: "ANDROID", required: true }),
      lastSeenAt: date(),
    },
  },
  {
    // "Advertise here": a seller or supplier pays for banner time on the home
    // page hero (priced per second, utils/adPricing.js); Ikiguzi approves it
    // (or rejects and refunds). Older bookings were a flat fee per product and
    // have no title or displaySeconds.
    model: "AdBooking", table: "ad_bookings", collection: "adbookings",
    fields: {
      bookingNumber: str({ len: 40, required: true, unique: true }),
      seller: ref("users", { required: true, index: true, fk: false }),
      sellerRole: en(["vendor", "supplier", "super_admin"], { default: "vendor", required: true }),
      // [{ id, name, image }]
      products: json([]),
      // The advertised product, and the banner's big text and the line under it.
      product: ref("products", { index: true, fk: false }),
      title: str({ len: 120 }),
      description: str({ len: 1000 }),
      // Seconds in the banner per turn, worked out by the server from what was paid.
      displaySeconds: int(),
      // Times shown in the banner and times Buy now / Description was pressed.
      views: int({ required: true, default: 0 }),
      clicks: int({ required: true, default: 0 }),
      placement: en(["HOMEPAGE_HERO"], { default: "HOMEPAGE_HERO", required: true }),
      pricePerProduct: money({ required: true }),
      amount: money({ required: true }),
      days: int({ required: true, default: 7 }),
      status: en(["AWAITING_PAYMENT", "PAID", "LIVE", "REJECTED", "ENDED", "CANCELLED", "PAUSED", "REMOVED"], { default: "AWAITING_PAYMENT", required: true, index: true }),
      paymentMethod: en(["MOMO", "AIRTEL"]),
      paymentStatus: en(["PENDING", "SUCCESS", "FAILED", "CANCELLED"], { default: "PENDING", required: true }),
      payment: ref("payments", { fk: false }),
      payerPhone: str({ len: 30 }),
      paidAt: date(),
      startsAt: date(),
      endsAt: date(),
      reviewedBy: ref("users", { fk: false }),
      reviewedAt: date(),
      rejectionReason: str({ len: 500 }),
      refund: ref("disbursements", { fk: false }),
    },
  },
  {
    // Automatic payouts: once money is released to a seller, supplier, rider or
    // affiliate, it is sent to this mobile money number without a request
    // (services/autoPayout.service.js, every minute).
    model: "PayoutPreference", table: "payout_preferences", collection: "payoutpreferences",
    fields: {
      user: ref("users", { required: true, unique: true, onDelete: "CASCADE" }),
      auto: bool({ required: true, default: false }),
      method: en(["MTN_MOMO", "AIRTEL_MONEY"], { default: "MTN_MOMO", required: true }),
      phone: str({ len: 30 }),
      accountName: str({ len: 100 }),
      lastSentAt: date(),
      lastError: str({ len: 300 }),
    },
  },
];
