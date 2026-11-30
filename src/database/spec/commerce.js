// Phase 3 tables: carts, orders, payments, escrow, ledger, wallets, payouts.
const { ref, str, text, int, num, money, bool, date, en, json } = require("./fields");

const PAYOUT_STATUS = ["PENDING", "PROCESSING", "PAID", "REJECTED", "FAILED"];
const accountDetails = (prefix) => ({
  [`${prefix}.accountName`]: str({ len: 150, required: true }),
  [`${prefix}.accountNumber`]: str({ len: 60, required: true }),
  [`${prefix}.bankName`]: str({ len: 80, default: "MTN MoMo" }),
});
const wallet = (ownerField, collection, model, table, extra = {}) => ({
  model, table, collection,
  fields: {
    [ownerField]: ref("users", { required: true, unique: true, onDelete: "CASCADE" }),
    pendingBalance: money({ required: true, default: 0 }),
    availableBalance: money({ required: true, default: 0 }),
    ...extra,
  },
});
const staffPayout = (ownerField, collection, model, table) => ({
  model, table, collection,
  fields: {
    payoutNumber: str({ len: 60, required: true, unique: true }),
    [ownerField]: ref("users", { required: true, index: true, onDelete: "CASCADE" }),
    amount: money({ required: true }),
    paymentMethod: en(["MOMO", "AIRTEL", "BANK"], { default: "MOMO" }),
    ...accountDetails("accountDetails"),
    status: en(PAYOUT_STATUS, { default: "PENDING", index: true }),
    transactionReference: str({ len: 120 }),
    rejectionReason: str({ len: 500 }),
    processedAt: date(),
  },
});

module.exports = [
  {
    model: "Cart", table: "carts", collection: "carts",
    fields: {
      user: ref("users", { required: true, unique: true, onDelete: "CASCADE" }),
      totalAmount: money({ required: true, default: 0 }),
    },
    children: {
      items: {
        model: "CartItem", table: "cart_items", parentKey: "cartId",
        fields: {
          product: ref("products", { required: true, onDelete: "CASCADE" }),
          // The size/colour chosen, for products with variants.
          variant: ref("product_variants", { fk: false }),
          quantity: int({ required: true, default: 1 }),
          price: money({ required: true }),
        },
      },
    },
  },
  {
    model: "Order", table: "orders", collection: "orders",
    fields: {
      user: ref("users", { index: true }), // null for guest manual orders
      source: en(["ONLINE", "MANUAL"], { default: "ONLINE", required: true, index: true }),
      "customer.name": str({ len: 150 }),
      "customer.phone": str({ len: 30 }),
      "customer.email": str({ len: 190 }),
      createdBy: ref("users"),
      paidOffline: bool(false),
      offlinePaymentMethod: en(["CASH", "MOMO", "BANK"]),
      sellerNote: str({ len: 500, default: "" }),
      orderNumber: str({ len: 60, required: true, unique: true }),
      "shippingAddress.street": str({ required: true }),
      "shippingAddress.city": str({ len: 120, required: true }),
      "shippingAddress.state": str({ len: 120 }), // legacy; new orders use province/district
      "shippingAddress.country": str({ len: 80, required: true }),
      "shippingAddress.postalCode": str({ len: 20 }),
      "shippingAddress.province": str({ len: 120 }),
      "shippingAddress.district": str({ len: 120 }),
      "shippingAddress.sector": str({ len: 120 }),
      // The buyer's map pin (needed for Ikiguzi rider delivery).
      "shippingAddress.lat": num(),
      "shippingAddress.lng": num(),
      // Who receives the parcel (may differ from the account holder).
      "recipient.name": str({ len: 150 }),
      "recipient.phone": str({ len: 30 }),
      "recipient.email": str({ len: 190 }),
      deliveryMethod: en(["standard", "express", "pickup"], { default: "standard" }),
      subtotal: money(),
      shippingFee: money({ required: true, default: 0 }),
      shippingMethod: en(["STANDARD", "EXPRESS", "PICKUP"], { default: "STANDARD", required: true }),
      totalAmount: money({ required: true }),
      paymentStatus: en(["PENDING", "CONFIRMED", "PAID", "FAILED", "REFUNDED", "DISPUTED"], { default: "PENDING", required: true, index: true }),
      paidAt: date(),
      orderStatus: en(["PENDING", "CONFIRMED", "PROCESSING", "READY_FOR_SHIPMENT", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "COMPLETED", "CANCELLED", "RETURNED", "REFUNDED", "FAILED"], { default: "PENDING", required: true, index: true }),
      paymentMethod: en(["MOMO", "AIRTEL", "CASH_ON_DELIVERY", "CARD", "BANK", "CASH"], { default: "MOMO", required: true }),
      deliveryOtp: str({ len: 12 }),
      deliveryOtpAttempts: int({ required: true, default: 0 }),
      deliveredVendors: json([], { ref: "users", array: true }),
      shippedAt: date(),
      // The seller's own steps (the order's status says where it is; these say when).
      acceptedAt: date(),
      preparedAt: date(),
      packagedAt: date(),
      paymentReminderSentAt: date(),
      isDelivered: bool(false),
      deliveredAt: date(),
      slaBreached: bool(false),
      slaBreachedAt: date(),
      cancellationReason: text(),
      adminNotes: text(),
      paymentReference: str({ len: 120 }),
      affiliateCode: str({ len: 60 }),
      affiliateUser: ref("users"),
      "coupon.code": str({ len: 60 }),
      "coupon.promotion": ref("promotions", { fk: false, index: true }),
      "coupon.vendor": ref("users", { fk: false }),
      "coupon.type": str({ len: 20 }),
      discountAmount: money({ required: true, default: 0 }),
      status: str({ len: 30 }), // legacy top-level status set by payment reconciliation
    },
    children: {
      items: {
        model: "OrderItem", table: "order_items", parentKey: "orderId",
        fields: {
          product: ref("products", { fk: false, index: true }),
          vendor: ref("users", { fk: false, index: true }),
          category: ref("categories", { fk: false }),
          name: str({ required: true }),
          // The size/colour bought ("Red / M"), for products with variants.
          variant: ref("product_variants", { fk: false }),
          variantLabel: str({ len: 120 }),
          // Bought at a flash-deal price (counts against the deal's units).
          deal: bool(false),
          price: money({ required: true }),
          quantity: int({ required: true }),
          image: str({ len: 1000 }),
          discount: money({ required: true, default: 0 }),
          // Server-resolved affiliate attribution for this item.
          affiliateUser: ref("users", { fk: false }),
          affiliateLink: ref("affiliate_links", { fk: false }),
          affiliateCode: str({ len: 60 }),
          affiliateClickedAt: date(),
          // Seller's affiliate rate (%) when the order was placed.
          affiliateVendorRate: num(),
        },
      },
      shippingBreakdown: {
        model: "OrderParcel", table: "order_parcels", parentKey: "orderId", noId: true,
        fields: {
          vendor: ref("users", { fk: false, index: true }),
          store: ref("stores", { fk: false }),
          storeName: str({ len: 150 }),
          zone: ref("shipping_zones", { fk: false }),
          zoneName: str({ len: 150 }),
          method: str({ len: 20 }),
          fee: money({ required: true, default: 0 }),
          originalFee: money(),
          eta: str({ len: 60 }),
        },
      },
    },
  },
  {
    model: "Payment", table: "payments", collection: "payments",
    fields: {
      parentOrder: ref("orders", { index: true }),
      user: ref("users", { index: true }),
      transactionReference: str({ len: 120, required: true, unique: true }),
      gatewayReference: str({ len: 120, unique: true }),
      method: en(["MOMO", "AIRTEL", "CASH_ON_DELIVERY", "CARD", "SPENN"], { required: true }),
      gateway: en(["PAYPACK", "MOMO", "AIRTEL", "FLUTTERWAVE", "KPAY"]),
      phoneNumber: str({ len: 30 }),
      provider: en(["MTN", "AIRTEL", "CASH", "CARD", "SPENN"], { required: true }),
      status: en(["PENDING", "PROCESSING", "SUCCESS", "FAILED", "REFUNDED", "CANCELLED"], { default: "PENDING", required: true, index: true }),
      amount: money({ required: true }),
      currency: str({ len: 8, default: "RWF", required: true }),
      gatewayFee: money({ required: true, default: 0 }),
      gatewayResponse: json(null),
      paidAt: date(),
      // What a standalone payment buys (e.g. BUYER_PREMIUM); null for order payments.
      purpose: str({ len: 30 }),
    },
  },
  {
    model: "PaymentWebhookLog", table: "payment_webhook_logs", collection: "paymentwebhooklogs",
    fields: {
      provider: en(["MTN_MOMO", "AIRTEL_MONEY", "PAYPACK", "FLUTTERWAVE", "KPAY"], { required: true }),
      externalTransactionId: str({ len: 120, required: true, unique: true }),
      internalOrderId: ref("orders", { required: true, fk: false, index: true }),
      status: en(["PENDING", "PROCESSED", "FAILED", "IGNORED"], { default: "PENDING", required: true }),
      amount: money({ required: true }),
      currency: str({ len: 8, default: "RWF", required: true }),
      rawPayload: json(null, { required: true }),
      errorMessage: text(),
    },
  },
  {
    model: "PricingSnapshot", table: "pricing_snapshots", collection: "pricingsnapshots",
    fields: {
      order: ref("orders", { required: true, index: true, onDelete: "CASCADE" }),
      product: ref("products", { required: true, fk: false }),
      vendor: ref("users", { required: true, fk: false }),
      unitPrice: money({ required: true }),
      quantity: int({ required: true }),
      grossTotal: money({ required: true }),
      commissionRuleApplied: ref("commission_rules", { fk: false }),
      commissionRateType: en(["PERCENTAGE", "FIXED"], { required: true }),
      commissionRateValue: money({ required: true }),
      commissionAmount: money({ required: true }),
      vendorNetEarnings: money({ required: true }),
      developerShare: money({ required: true, default: 0 }),
      adminShare: money({ required: true, default: 0 }),
      affiliateShare: money({ required: true, default: 0 }),
      vendorAffiliateShare: money({ required: true, default: 0 }),
      gatewayFee: money({ required: true, default: 0 }),
      hasAffiliate: bool(false),
      currency: str({ len: 8, default: "RWF", required: true }),
    },
  },
  {
    model: "Settlement", table: "settlements", collection: "settlements",
    indexes: [{ fields: ["orderId", "orderItemId"], unique: true }],
    fields: {
      orderItemId: { type: "ref", ref: "order_items", fk: false, column: "orderItemId" },
      settlementReference: str({ len: 80, required: true, unique: true }),
      order: ref("orders", { required: true, index: true, fk: false }),
      vendor: ref("users", { required: true, index: true, fk: false }),
      grossAmount: money({ required: true }),
      commissionAmount: money({ required: true }),
      netAmount: money({ required: true }),
      developerShare: money({ required: true, default: 0 }),
      adminShare: money({ required: true, default: 0 }),
      affiliateShare: money({ required: true, default: 0 }),
      // Part of affiliateShare paid by the seller (their own affiliate rate).
      vendorAffiliateShare: money({ required: true, default: 0 }),
      gatewayFee: money({ required: true, default: 0 }),
      // Commission % applied (from the matching rule) and who bore the provider fee.
      commissionRate: num(),
      gatewayFeePayer: en(["MVEC", "SELLER"], { default: "MVEC", required: true }),
      affiliateUser: ref("users", { fk: false }),
      status: en(["HELD", "RELEASED", "ADMIN_HOLD", "REFUNDED", "CANCELLED"], { default: "HELD", required: true, index: true }),
      releasedAt: date(),
      adminHoldReason: text(),
    },
  },
  {
    model: "LedgerAccount", table: "ledger_accounts", collection: "ledgeraccounts",
    fields: {
      accountNumber: str({ len: 80, required: true, unique: true }),
      accountType: en(["ESCROW_HOLDING", "PLATFORM_REVENUE", "VENDOR_PAYABLE", "SUPPLIER_PAYABLE", "COURIER_PAYABLE", "BUYER_REFUND_HOLD", "DEVELOPER_REVENUE", "ADMIN_REVENUE", "AFFILIATE_COMMISSION", "GATEWAY_FEES", "BUYER_PAYMENTS", "PAID_OUT", "AD_BUDGETS"], { required: true, index: true }),
      ownerId: { type: "ref", ref: "users", fk: false, column: "ownerId" },
      currency: str({ len: 8, default: "RWF", required: true }),
      balance: money({ required: true, default: 0 }),
    },
  },
  {
    model: "LedgerEntry", table: "ledger_entries", collection: "ledgerentries",
    fields: {
      transactionReference: str({ len: 120, required: true, index: true }),
      debitAccount: ref("ledger_accounts", { required: true }),
      creditAccount: ref("ledger_accounts", { required: true }),
      amount: money({ required: true }),
      currency: str({ len: 8, default: "RWF", required: true }),
      entryType: en(["PAYMENT_ESCROW_LOCK", "ESCROW_RELEASE_VENDOR", "PLATFORM_COMMISSION_DEDUCTION", "COURIER_FEE_PAYOUT", "BUYER_REFUND", "ADMIN_MANUAL_ADJUSTMENT", "AFFILIATE_COMMISSION", "PAYMENT_RECEIVED", "PAYOUT_SENT", "AD_BUDGET_RESERVED", "AD_BUDGET_RETURNED", "AD_CLICK_REVENUE", "SUBSCRIPTION_FEE", "GATEWAY_FEE", "AD_PLACEMENT_FEE"], { required: true }),
      relatedOrder: ref("orders", { fk: false, index: true }),
      description: text({ required: true }),
    },
  },
  wallet("vendor", "vendorwallets", "VendorWallet", "vendor_wallets", {
    totalEarned: money({ required: true, default: 0 }),
    totalWithdrawn: money({ required: true, default: 0 }),
    currency: str({ len: 8, default: "RWF", required: true }),
  }),
  {
    // Balance shown on the seller Payouts page (Mongoose model `VendorBalance`).
    model: "VendorBalance", table: "vendor_balances", collection: "vendorbalances",
    fields: {
      vendor: ref("users", { required: true, unique: true, onDelete: "CASCADE" }),
      store: ref("stores", { fk: false }),
      totalEarned: money({ required: true, default: 0 }),
      commissionPaid: money({ required: true, default: 0 }),
      pendingBalance: money({ required: true, default: 0 }),
      availableBalance: money({ required: true, default: 0 }),
      withdrawnAmount: money({ required: true, default: 0 }),
    },
  },
  {
    model: "Payout", table: "payouts", collection: "payouts",
    fields: {
      vendor: ref("users", { required: true, index: true, onDelete: "CASCADE" }),
      payoutNumber: str({ len: 60, required: true, unique: true }),
      amount: money({ required: true }),
      payoutMethod: en(["MOMO", "AIRTEL", "BANK"], { default: "MOMO" }),
      ...accountDetails("payoutDetails"),
      status: en([...PAYOUT_STATUS, "CANCELLED"], { default: "PENDING", required: true, index: true }),
      transferReference: str({ len: 120 }),
      rejectionReason: str({ len: 500 }),
      note: str({ len: 500, default: "" }),
      processedAt: date(),
    },
  },
  {
    // Money Ikiguzi sends to a mobile money number: refunds, seller and affiliate withdrawals.
    model: "Disbursement", table: "disbursements", collection: "disbursements",
    fields: {
      kind: en(["REFUND", "AFFILIATE_PAYOUT", "VENDOR_PAYOUT"], { required: true, index: true }),
      // MOMO: sent to `phone` through Paypack. CARD: refunded to the card of `cardTransactionId` through Flutterwave.
      // MANUAL: no provider refund API (e.g. K-Pay card); an admin refunds and marks it done.
      channel: en(["MOMO", "CARD", "MANUAL"], { default: "MOMO", required: true }),
      recipient: ref("users", { required: true, fk: false }),
      phone: str({ len: 30 }),
      cardTransactionId: str({ len: 120 }),
      amount: money({ required: true }),
      order: ref("orders", { fk: false, index: true }),
      affiliatePayout: ref("affiliate_payouts", { fk: false }),
      vendorPayout: ref("payouts", { fk: false }),
      idempotencyKey: str({ len: 120, required: true, unique: true }),
      status: en(["QUEUED", "SENT", "SUCCESS", "FAILED"], { default: "QUEUED", required: true, index: true }),
      gatewayReference: str({ len: 120, index: true }),
      attempts: int({ required: true, default: 0 }),
      lastError: str({ len: 300, default: "" }),
      nextAttemptAt: date({ default: "now" }),
      completedAt: date(),
    },
  },
  wallet("adminUser", "adminwallets", "AdminWallet", "admin_wallets", {
    totalEarned: money({ required: true, default: 0 }),
    totalWithdrawn: money({ required: true, default: 0 }),
  }),
  staffPayout("adminUser", "adminpayouts", "AdminPayout", "admin_payouts"),
  wallet("developerUser", "developerwallets", "DeveloperWallet", "developer_wallets", {
    totalEarned: money({ required: true, default: 0 }),
    totalWithdrawn: money({ required: true, default: 0 }),
  }),
  staffPayout("developerUser", "developerpayouts", "DeveloperPayout", "developer_payouts"),
  {
    model: "CommissionRule", table: "commission_rules", collection: "commissionrules",
    fields: {
      name: str({ len: 150, required: true }),
      ruleType: en(["GLOBAL", "CATEGORY", "VENDOR", "PRODUCT"], { required: true }),
      // RETAIL: sales to buyers. WHOLESALE: supplier → vendor orders (targetVendor is then the supplier).
      scope: en(["RETAIL", "WHOLESALE"], { default: "RETAIL", required: true }),
      targetCategory: ref("categories", { fk: false }),
      targetVendor: ref("users", { fk: false }),
      targetProduct: ref("products", { fk: false }),
      rateType: en(["PERCENTAGE", "FIXED"], { default: "PERCENTAGE", required: true }),
      rateValue: money({ required: true }),
      priority: int({ required: true, default: 0 }),
      isActive: bool(true),
    },
  },
  {
    model: "ProviderStatement", table: "provider_statements", collection: "providerstatements",
    fields: {
      provider: en(["MTN_MOMO", "AIRTEL_MONEY"], { required: true }),
      externalTransactionId: str({ len: 120, required: true, index: true }),
      amount: money({ required: true }),
      currency: str({ len: 8, default: "RWF", required: true }),
      transactionDate: date({ required: true }),
      reconciliationStatus: en(["MATCHED", "MISMATCHED", "MISSING_IN_LEDGER"], { default: "MISSING_IN_LEDGER", required: true }),
    },
  },
  {
    // A product's sizes/colours, each with its own stock and (optionally) price.
    model: "ProductVariant", table: "product_variants", collection: "productvariants",
    fields: {
      product: ref("products", { required: true, index: true, onDelete: "CASCADE" }),
      label: str({ len: 120, required: true }), // "Red / M"
      options: json({}), // { Color: "Red", Size: "M" }
      sku: str({ len: 80 }),
      price: money(), // null: the product's price
      stockQuantity: int({ required: true, default: 0 }),
      image: str({ len: 1000 }),
      position: int({ required: true, default: 0 }),
    },
  },
  {
    // A buyer sending items back after delivery (services/returns.service.js).
    model: "ReturnRequest", table: "return_requests", collection: "returnrequests",
    fields: {
      returnNumber: str({ len: 40, required: true, unique: true }),
      order: ref("orders", { required: true, index: true, fk: false }),
      buyer: ref("users", { required: true, index: true, fk: false }),
      vendor: ref("users", { required: true, index: true, fk: false }),
      // [{ orderItemId, product, variant, name, variantLabel, quantity, price, image }]
      items: json([]),
      reason: en(["DAMAGED", "WRONG_ITEM", "NOT_AS_DESCRIBED", "MISSING_PARTS", "DOES_NOT_FIT", "CHANGED_MIND", "OTHER"], { required: true }),
      description: text(),
      photos: json([]),
      status: en(["REQUESTED", "APPROVED", "REJECTED", "ESCALATED", "RECEIVED", "REFUNDED", "CANCELLED"], { default: "REQUESTED", required: true, index: true }),
      refundAmount: money({ required: true, default: 0 }),
      sellerNote: text(), // return instructions, or why it was rejected
      adminNote: text(),
      respondBy: date(),
      approvedAt: date(),
      receivedAt: date(),
      refundedAt: date(),
      // [{ status, at, note, by }]
      history: json([]),
    },
  },
  {
    // "Tell me when it's back" / "tell me when the price drops".
    model: "ProductAlert", table: "product_alerts", collection: "productalerts",
    indexes: [{ fields: ["userId", "productId", "kind"], unique: true }],
    fields: {
      user: ref("users", { required: true, onDelete: "CASCADE" }),
      product: ref("products", { required: true, index: true, onDelete: "CASCADE" }),
      kind: en(["BACK_IN_STOCK", "PRICE_DROP"], { required: true }),
      priceAtSignup: money(),
      active: bool(true, { index: true }),
      notifiedAt: date(),
    },
  },
];
