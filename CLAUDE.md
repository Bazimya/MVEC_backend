# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

The Ikiguzi (MVEC) marketplace API: Express 5 on MySQL/MariaDB. The website (`../Mvec_frontend`) and the Flutter app (`../Mvec_Mobile`) call it under `/api`. People see the name **Ikiguzi**; "MVEC" survives only in code, folder names and stored values (for example `gatewayFeePayer: "MVEC"`, `MVEC-PRD-…` ids). Never rename stored values.

## Commands

```bash
npm run dev                 # nodemon on :4000 (refuses to start without a reachable, migrated database)
npm run db:migrate          # create/update every table
npm run db:seed             # demo admin, sellers, buyer, catalog (refused on a live server)
npm test                    # every test, one file at a time, against DB_DATABASE + "_test"
node --require ./tests/helpers/env.js --test tests/integration/rider.delivery.test.js   # one file
npm run test:e2e            # flows against a running server
```

Tests need MySQL. `tests/helpers/mysql.js` creates and migrates the `_test` database and empties it between tests. Run files one at a time, because they share one database. `tests/financial.controller.test.js` has a 50 ms benchmark that fails on a busy machine.

## Development or live (`src/config/env.js`)

- `isLive()` is the only switch. Only `NODE_ENV=development` or `test` is a development server. Anything else, including no `NODE_ENV`, is live. Never compare `NODE_ENV` to `"production"`.
- On a live server, `startupReport()` refuses to start with unsafe settings: a weak `JWT_SECRET`, no database password, a localhost `FRONTEND_URL`, example webhook secrets or admin password, or no SMS gateway while `SHOW_RIDER_CODES=false`. A development server only warns.
- A live server never simulates payments, never prints SMS codes, and never accepts unsigned webhooks.
- Exception, until a gateway is connected: `TEST_PAYMENTS=on` (`testPayments()` / `simulatedPaymentsAllowed()` in `config/env.js`) lets a live server simulate any gateway that has no keys, so the deployed site can be tested end to end. A gateway with keys still takes real money. `GET /api/payments/mode` tells clients, and the website shows a test-mode banner (`components/TestModeBanner.jsx`). Remove it before taking real orders.
- The one exception, until SMS works: riders (sign-up and sign-in only) see their code on screen when no text can be sent. It is on by default, live servers included (`showRiderCodes()` in `config/env.js`). `SHOW_RIDER_CODES=false` turns it off. Keep it on until the owner says otherwise.
- Requiring `src/config/env.js` loads `.env`, so `server.js` requires it first.

## Data layer

- Models in `src/models/*` are Mongoose-style wrappers (`src/database/mongoose-compat`) over Sequelize.
- Users, stores, products and similar tables are hand-written in `src/database/models/`. Every other table is a spec in `src/database/spec/` (`commerce.js`, `platform.js`, `delivery.js`).
- A new field needs a migration in `src/database/migrations/` plus the spec. Hand-written models also need their `mongoose-compat/registry.js` entry.
- `updateOne` / `findOneAndUpdate` re-check the filter inside the UPDATE. Use a conditional update for anything two people can race on, as in "first rider to accept wins" and the code-attempt counters.
- Ids are 24-character hex strings.

## Sellers before approval (`services/listingApproval.service.js`)

- Vendors and suppliers can do everything from sign-up: add products, stock, stores and prices. Buyers see their products only once an admin sets the seller's `verificationStatus` to VERIFIED.
- Until then, a product meant to go live is stored as `PENDING_APPROVAL`, which no buyer-facing query shows (they all read `ACTIVE`/`OUT_OF_STOCK`). Create, update and supplier publish apply `statusFor()`. Stock changes never move a waiting product to `OUT_OF_STOCK`.
- The admin's verify decision calls `followDecision()`. VERIFIED puts waiting products live, and REJECTED takes live ones back to waiting. Drafts and hidden products stay as the seller left them.

## Marketplace features

- **Variants** (`services/variant.service.js`, `product_variants`): a product's sizes and colours, each with its own stock and an optional own price. The product's `stockQuantity` is their sum. Cart and checkout lines name one as `"productId~variantId"`, and `parseKey()` reads that everywhere a product id is taken. Checkout takes the variant's stock first, atomically. Cancelling or expiry gives it back.
- **Flash deals** (`dealPrice/dealStartsAt/dealEndsAt/dealQuantity/dealSold` on products): `utils/pricing.util.js` `effectivePrice()` applies a live deal, so every price follows it. Load `PRICE_FIELDS` wherever you price. Deal units are counted at checkout (`order_items.deal`) and given back on cancel. `GET /api/products/deals`. Products sent to clients carry `deal` (`dealView`).
- **Returns** (`services/returns.service.js`, `/api/returns`): within `returnWindowDays` (admin setting, default 7) of that seller's handover. REQUESTED → APPROVED (with instructions) → RECEIVED → REFUNDED, or REJECTED → the buyer escalates → Ikiguzi decides. A return unanswered by `respondBy` escalates on its own (slaWorker). The seller can also refund without taking the items back. Escrow is already released at delivery, so the refund posts reverse ledger entries: the seller's net share leaves their balance (which may go below zero), Ikiguzi's commission and the payment fee leave Ikiguzi's revenue, and the affiliate's share is reversed. The delivery fee is never refunded.
- **Alerts** (`services/alerts.service.js`): back in stock and price drop, checked every minute. Saving to the wishlist watches the price.
- **Reviews and ratings** (`controllers/review.controller.js`, `services/rating.service.js`, `reviews` table): a buyer can review a product once, after an order containing it is DELIVERED or SHIPPED. The rating is a whole number 1 to 5; the written part is optional, but 5 to 1,000 characters when given. A product's `averageRating` and `reviewCount` are never stored: `rating.service.attach()` works them out from PUBLISHED reviews on every product endpoint (list, one product, slug, recommendations, deals, vendor list), so cards and the product page always agree. `GET /api/reviews/product/:id` (public, optional sign-in) also returns the `distribution` per star and `viewer` (`signedIn`, `reviewed`, `canReview`), and marks the caller's own review `mine`. Its `averageRating` stays a string ("4.3").
- **Seller badges** (`services/badge.service.js`): Verified, Top rated, Ships fast and New seller, computed from data and cached for 10 minutes. They appear on product pages and store pages.
- **Seller documents**: `POST /api/uploads/documents` saves an ID or registration paper to `private-uploads/`. Only the owner and admins can read it, through `GET /api/uploads/private/:name`. It's stored in `vendors.documents` or `suppliers.documents` (`utils/sellerDocuments.js`).
- **Push** (`services/push.service.js`): FCM HTTP v1 with `FIREBASE_PROJECT_ID/CLIENT_EMAIL/PRIVATE_KEY`. Every `notification.service.notify()` is also pushed to the user's devices (`/api/notifications/devices`). It's off without the keys.

## Categories, attributes and specifications

- **Library**: `database/catalogDefaults.js` (18 groups and their subcategories, 61 attributes, 17 templates) is written by `services/catalogSeed.service.js` from migration `20261209000200` and `npm run catalog:seed`. It is idempotent (matched by slug, or name under the same parent), never overwrites what an admin changed, and adds a default template only to a category that never had one. Legacy categories named in `LEGACY_MAP` hand their products (flagged `specsReview`), subcategories, commission rules, promotions and the `category` name strings on users/vendors/suppliers/wholesale products to the library category, and stay inactive with `mergedIntoId`. Nothing is deleted; order items keep their old category.
- **Tree** (`services/category.service.js`, `routes/category.routes.js`): only admins create, edit, move, reorder, merge and switch off. Slugs are unique (a subcategory's starts with its parent's); a category can't go under its own descendant (422). Switching off or merging never deletes products; a category with products or subcategories can't be removed.
- **Sellers never create public categories.** `POST /api/categories` from a vendor or supplier creates a category request (202), as does `POST /api/category-requests`. Admins answer with `POST /api/category-requests/:id/review {action: UNDER_REVIEW | APPROVE | REJECT | MERGE}` (`services/categoryRequest.service.js`). Existing names and open duplicates are refused with the existing one.
- **Templates** (`services/template.service.js`): `resolve(categoryId)` builds the form root-down from `category_attributes`. A child's row for the same attribute overrides it in place (required, label, options, units, flags), and `disabled` removes an inherited field. `PUT /api/categories/:id/template {fields}` replaces a category's own rows, bumps `templateVersion` on it and every descendant, records `category_template_versions`, and re-checks their products. Resolved templates are cached 5 minutes and cleared on every change.
- **Specifications** (`services/productSpec.service.js`): `products.specs` is `{ attributeSlug: value }`, checked against the resolved template on create and update when the client sends `specs` (required fields included, 400 with `errors`). Older clients that send none still work: values are kept or taken from the old fixed attributes, and the product is flagged `specsReview`. A template change never rewrites a seller's values; it flags the product. `product_specs` holds one indexed row per filterable/searchable/comparable value (measurements in the attribute's base unit) for SQL filters.
- **Variants** must use the category's variation attributes (when its template has any; "Colour" and "Size" map to them), with canonical option values. SKUs are unique within the product and across the seller's other products and variants.
- **Seller collections** (`/api/collections`, `services/collection.service.js`) group a seller's own products and never touch the marketplace tree.
- Admin data health: `GET /api/categories/admin/health`, `POST /api/categories/admin/revalidate`.
- **Buyers** (`services/browse.service.js`): `GET /api/products/browse` filters on the server (category with its whole subtree by id, slug or name; `q` over name, brand, description, SKU and indexed specification values; `f[slug]=a,b` any-of, `f[slug]=min..max` ranges, different fields all-of; `min`/`max` on the effective price; `deal`, `stock`, `sort`, `page`, `limit` ≤ 60) and loads only the page in full. Express 5 keeps `f[...]` keys flat; `browse` reads them. `GET /api/categories/:id/filters` gives the template's filterable fields with value counts or min/max. `GET /api/products/compare?ids=` (2–4) returns the comparable fields any of them has. Product pages carry `specifications` and `categoryPath`.
- `productSpec.reindex(product)` rebuilds `product_specs` from the specs and the variants (a variant's option value for a variation attribute is filterable too); call it after saving specs or variants.

## "Advertise here" (`services/adBooking.service.js`, `/api/ad-bookings`)

- This is separate from the pay-per-click campaigns (`advertising.service.js`). A vendor or supplier books one product with its own banner title and description, and pays the flat `adPrice` (admin setting, default 5,000 RWF) by MTN or Airtel mobile money (standalone payment, purpose `AD_BOOKING`). Every ad shows 5 seconds per turn (`utils/adPricing.js`, `SLIDE_SECONDS`); the client never sets the price or the time.
- A verified payment makes the booking LIVE in the home hero (`GET /api/advertisements?placement=HOMEPAGE_HERO`) for `adDays` (default 7). Ikiguzi can pause, remove, or reject it, which refunds the paying number through `disbursement.queue`. Older bookings with no `displaySeconds` still wait in PAID for an admin.
- Sellers manage their own ads: `PATCH /api/ad-bookings/:id` edits title, description or product (the product's picture is the ad's picture) while the ad is AWAITING_PAYMENT, LIVE or PAUSED, and never changes status, price or dates, so it can't skip payment or undo Ikiguzi's pause. `DELETE /api/ad-bookings/:id` cancels an unpaid ad, or ends a LIVE/PAUSED one now (ENDED, fee earned, no refund: only Ikiguzi refunds). The record is kept. The hero feed shows one ad per product.
- Ledger: when paid, BUYER_PAYMENTS → ESCROW_HOLDING. When the ad ends or is removed, ESCROW_HOLDING → PLATFORM_REVENUE (`AD_PLACEMENT_FEE`); older bookings earned it on approval. On rejection, ESCROW_HOLDING → BUYER_REFUND_HOLD.
- `admin.ops getAttention` also counts riders waiting for approval, returns waiting on Ikiguzi, late rider pickups, ready parcels with no rider for 30 minutes, and paid ad bookings.

## Money

- The buyer pays Ikiguzi, and the money sits in escrow. `services/payment.service.js` locks one settlement per order item, plus one commission-free settlement per parcel's delivery fee.
- `services/handover.service.js` is the only place a seller's money is released after delivery. `markDelivered` records the delivery and `settle` moves the money. A seller (`PATCH /orders/:id/deliver`, for parcels it carries itself or a pickup order) or a rider (`/api/rider/deliveries/:id/confirm`) uses the buyer's 6-digit `deliveryOtp`, which locks after 5 wrong tries. An admin never does: Ikiguzi uses the audited intervention (below).
- A rider's delivery is settled by `delivery.settleDelivery`: it claims `settlementStatus` PENDING/FAILED → SETTLING with a conditional update, so two callers never both pay. A failure keeps the parcel DELIVERED, records FAILED + the reason, and `retrySettlements` (slaWorker, every minute) tries again.
- An order becomes DELIVERED once every seller in it has handed over.
- When a rider carried a parcel, its fee settlement moves to the rider's wallet (`VendorWallet` keyed by user id) before it is released.
- `financial.service.js` keeps the double-entry ledger. Never update wallets or settlements anywhere else.
- At release, each settlement splits into the seller's net (VENDOR_PAYABLE), Ikiguzi's commission (PLATFORM_REVENUE), the affiliate's share (AFFILIATE_COMMISSION) and the provider fee (GATEWAY_FEES).
- **Automatic payouts** (`services/autoPayout.service.js`, `/api/auto-payouts`, table `payout_preferences`): sellers, suppliers, riders and affiliates can turn on "send automatically" with a mobile money number. Every minute (slaWorker) the available balance goes out through `disbursement.queue`: wallets from 1,000 RWF, affiliates from 10,000 RWF. A failure waits 30 minutes before the next try. Because the money leaves at delivery, a later return can take a seller's balance below zero.

## Ikiguzi riders (`services/delivery.service.js`, `config/delivery.js`)

This is KitchenLink's delivery-worker model, with one job per seller parcel.

**Setup**
- A store sets a pickup pin and `riderDelivery`. Buyers send `shippingAddress.lat/lng`.
- `shipping.service.quoteShipping` prices that store's parcel by distance, with `method: "RIDER"`. Without pins, or beyond 30 km, the seller's own zones apply.
- Free-delivery coupons never cover rider parcels.

**A job's life**
- Paying leaves the order CONFIRMED (`payment.service`). Riders hear nothing yet. The seller then walks one strict path, and only the seller does (admins and riders get 403): `ACCEPTED` (sets `orders.acceptedAt`, creates the `Delivery` for each rider parcel and offers it) → `PROCESSING` (preparing) → `PREPARED` (`preparedAt`) → `PACKAGED` (`packagedAt`) → `READY_FOR_SHIPMENT` (`Delivery.readyAt`). `controllers/order.controller.js` `advanceFulfilment` enforces the order; `sellerNextStatuses` is what `nextSteps` tells the clients. Orders already preparing before this existed (no `acceptedAt`) and seller-recorded MANUAL orders keep the older looser steps. On a multi-seller order the stage timestamps are shared.
- **Vehicles** (`config/delivery.js`): BICYCLE < MOTORCYCLE < CAR (walking is gone; MOTORBIKE is an accepted alias for MOTORCYCLE). The seller names the smallest vehicle the order needs (`minVehicle` on accept, `PATCH /api/orders/vendor/:id/vehicle`). `canCarry` is checked in `listAvailable`, `accept` (again inside the atomic UPDATE) and `intervene`. Raising the requirement releases a rider who can't carry it (before collection only; 409 after).
- **Seeing and claiming**: every approved rider sees open parcels they can carry (`listAvailable`): no online, position or "was offered" condition. Claiming sets them online. First to claim wins (conditional UPDATE). Serialized rider payloads never carry product images, and item names only after claiming. Offers still push to nearby riders and wake district riders.
- **Pickup code**: when the seller marks it ready, `ensurePickupCode` makes a 6-digit code (`deliveries.pickupCode`, expires after `DELIVERY_PICKUP_CODE_HOURS`) that only the claiming rider is sent. The seller enters it (`POST /api/orders/vendor/:id/verify-pickup`, rate limited): wrong tries are counted atomically and lock after `DELIVERY_PICKUP_CODE_MAX_ATTEMPTS`, the right one is spent in the same UPDATE that marks the parcel PICKED_UP (`pickupVerifiedBy/At`) and moves the order to SHIPPED. A rider can't collect for themselves (`PATCH /status` refuses PICKED_UP); their only step is OUT_FOR_DELIVERY. This code is separate from the buyer's `deliveryOtp`, which is shown to the buyer only once the parcel is on its way (or a pickup order is ready), never to sellers or admins.
- **Giving back**: before collection the rider calls `POST /api/rider/deliveries/:id/release {reason}` (reason required); it returns to the pool and is never offered to them again. After collection only Ikiguzi can move it.
- **History**: `order_events` (`models/OrderEvent.js`, `services/orderEvents.service.js`) is append-only (every transition, who, role, from/to status, reason, reference; a DB trigger blocks UPDATE where the user may create triggers). Never rewrite it; add events with `events.log/record`. `stagesFor()` is the one eight-stage timeline (`timeline` on every order payload: PAID, ACCEPTED, PREPARING, PACKAGED, READY, COLLECTED, ON_THE_WAY, DELIVERED, each completed/current/upcoming), and states are only ever proven by recorded data, never invented for old orders.
- **Admin is an observer**: no ordinary status, pickup or delivery action. The only way in is `POST /api/admin/orders/:id/intervene {action, reason ≥ 10 chars}` (`delivery.service.intervene`: RELEASE_ASSIGNMENT, CONFIRM_PICKUP, HANDOVER, CONFIRM_DELIVERY, RETRY_SETTLEMENT), which writes an ADMIN_INTERVENTION event (admin, reason, status before/after) and the admin audit log.
- A rider who accepted early follows the seller's steps (`sellerStepped`); `markReady` tells them to collect. `serialize` returns `stage` (AVAILABLE | CLAIMED | READY_FOR_PICKUP | COLLECTED | ON_THE_WAY | DELIVERED), `ready`, `progress` (the eight stages) and `minVehicle`. Every notification is also pushed on the socket as `notification` to `user:<id>` so open pages update at once.
- Steps are ASSIGNED → PICKED_UP (seller's code) → OUT_FOR_DELIVERY (rider), then `confirm` with the buyer's code.
- Sellers can't move a rider parcel to shipped or out for delivery. The order follows the rider. Going offline hands parcels not yet picked up back to the pool.
- Store rider delivery is on by default once a store has a pin (`riderDelivery` default true). A buyer with no door pin is pinned from the typed address (`geocode.approximate`: street, sector, district, then sector, then district; off in tests unless `enableInTests()`, off with `GEOCODER_URL=off`), so the parcel still goes to riders. Without a store pin, or when the search finds nothing, checkout falls back to the seller delivering; `nudgePinless` tells the seller to pin the store.
- Wake-ups (`wakeRiders`, every dispatch): approved riders not offered by live position but last seen within range (twice the range when nobody is in range), or working the store's district (`riders.districts`), are notified once per parcel (`deliveries.alerted`) and may take it. Offer notifications link to `/delivery/offers/:id` (`GET /api/rider/deliveries/:id`).
- No rider after `DELIVERY_SELLER_FALLBACK_MINUTES` (10, `checkUnclaimed` every minute): the seller is told once and may `POST /api/orders/vendor/:id/self-deliver` while no rider has accepted. The parcel becomes STANDARD and its fee goes to the seller.
- Maps (`/api/geo`): `GET /search?q=` turns a street into pins in Rwanda (Nominatim, one request a second, cached a day; `GEOCODER_URL`, `GEOCODER_USER_AGENT`). `POST /me {lat,lng}` (sign-in prompt) fills only empty pins: buyer default address, seller/supplier primary store (riders on), rider position; also `preferences.lastPin`.
- Phone codes (`config/phoneCodes.js`, `GET /api/auth/phone-codes`): required only with a real SMS provider (Pindo, Africa's Talking) or `PHONE_CODES=on` (tests set it on). Off: guests check out with their number alone (never into an account with a password: 409 `SIGN_IN_REQUIRED`), "follow my order" needs the phone and an order number, riders register with `{ phone, password }` and sign in with the password.
- Guest verify with `track: true` (signed-out "follow my order") answers 404 for a number with no account instead of creating one.
- Late pickup (`checkLatePickups`, every minute): `DELIVERY_PICKUP_MINUTES` after claiming (or after ready, whichever is later), the rider is reminded `DELIVERY_PICKUP_WARN_MINUTES` before, flagged at the deadline (rider and admins told), and the parcel goes to another rider `DELIVERY_PICKUP_REASSIGN_MINUTES` after it. Admins can hand a parcel back sooner (`POST /api/admin/deliveries/:id/release`, a reason is required).

**Live tracking (`services/tracking.service.js`)**
- Each GPS fix (`PATCH /api/rider/location`) can carry heading, speed and accuracy.
- `GET /api/orders/:id/live` shows the rider, road route, distance and ETA to the buyer, the seller (its own parcels) and admins. `GET /api/rider/deliveries/:id/navigation` adds turn-by-turn steps. `GET /api/admin/deliveries` lists every parcel on the way.
- Routes come from OSRM (`OSRM_URL`, OpenStreetMap roads, about one call a second, cached), and fall back to straight lines when it's empty or down. Tests set it empty.

**Accounts**
- Riders choose a vehicle (bicycle, motorcycle or car) when they sign up; an admin's "Add courier" takes one too (the smallest if none). Riders sign up with a phone code: `POST /auth/send-otp` → `POST /auth/verify-otp` with `role: "delivery"` → `POST /api/rider/register`. The website (`/signup`, "Delivery worker") and the app (`/rider`) both use this. Riders choose a password at sign-up and sign in with phone and password like everyone else, or with a phone code (`purpose: "login"`). Riders from before this have a random password and `lastPasswordChangeAt: null`. For them `hasPassword` is false, and `change-password` lets them set a first one without a current password. Google sign-up never creates riders.
- Self sign-ups wait for admin approval (`/api/admin/riders`). An admin's "Add courier" creates an approved rider.
- Before accepting, a rider sees only the pickup area and fee. The buyer's name, phone and pin appear once the job is theirs.

## Locations

- Supplier stores have a pickup pin and `riderDelivery`, like vendor stores. The primary store's pin is copied to the supplier's buyer-facing shop (`supplierStore.syncShopPickup`, and `supplierRetail.ensureShop`).
- Riders pick one of Rwanda's 30 districts (`riders.district/province`, `PATCH /api/rider/area`, `config/rwandaLocations.js`). Offers still go by live GPS.
- Products sent to clients carry `bulkSeller: true` when the seller is a supplier account (product.controller `plain`).

## Messages (`/api/conversations`, `services/contacts.service.js`)

- Businesses (vendors, suppliers, Ikiguzi) are public: anyone may find them; their phone and email stay private. Buyers and delivery people are found only by someone dealing with them (a seller's customers, a shared parcel); admins find everyone. `GET /contacts?q=&type=&browse=1` (without `browse`, a `q` under 2 letters returns nothing, as older apps expect) and `GET /contacts/:userId` (the profile card) follow those rules; `tests/integration/contacts.test.js` covers them.
- Your own messages never count as unread.
- `updateMany` with `$addToSet`/`$push`/`$pull` updates row by row in `database/mongoose-compat/model.js`: a bulk UPDATE used to replace the whole array.

## Admin team and permissions (`services/adminAccess.service.js`, `/api/admin/team`)

- An administrator is a `super_admin` user. **No `admin_members` row (or the SUPER_ADMIN role) = full access**, so every administrator from before the feature works as before. A row with another role restricts them to its saved `permissions` (a list of keys such as `payouts.approve`). `status` ACTIVE/SUSPENDED is "pause"; "remove access" blocks the user and keeps the row, so a restored member gets the same access back and never becomes a full admin by accident.
- `middleware/auth.middleware.js` `protect` calls `applyAdminAccess` for every `super_admin` request (like `applyStaffAccess` for seller staff). It asks `requiredPermission(method, req.originalUrl, body)`, which reads the one rule table in the service: a permission key, `{any}`, `{all}`, `ALWAYS` or `OWNER_ONLY`. **Unlisted `/api/admin/*` routes and unlisted writes are OWNER_ONLY** (full Super Admins), unlisted reads are public/own data. A paused member keeps `/api/auth/*` and their own notifications and nothing administrative.
- **A new admin endpoint needs a rule in `adminAccess.service.js` RULES** (and a line in `middleware/adminAudit.js`). `tests/integration/admin.team.test.js` walks every router and fails for any route reachable by `super_admin` that has no rule or reviewed reason (`authorize()` tags its roles on `.roles` for this).
- Permissions are grouped like the dashboard (`GROUPS`); a manage permission lists the view permission it needs (`requires`) and `normalize()` adds it. `ROLES` are templates: SUPER_ADMIN, OPERATIONS_MANAGER, ONBOARDING_OFFICER, FINANCE_OFFICER, SUPPORT_AGENT, TRUST_SAFETY_OFFICER, DISPUTES_RETURNS_OFFICER, CATALOGUE_MODERATOR, MARKETING_MANAGER, ANALYST_AUDITOR. A custom role is `roleKey: "CUSTOM"` + `roleName` + its own permissions, stored on the member.
- Team rules (`controllers/admin.team.controller.js`): nobody changes their own access; only a full Super Admin creates or changes a Super Admin or grants `admins.manage`; a delegated manager can only grant permissions they have; access changes need the acting admin's own password; at least one active full Super Admin always remains. The controller sets `res.locals.auditAction/auditDetail` so the audit log says who changed what (added/removed permissions).
- `adminUpdateUser` refuses a restricted member changing an administrator's account (an "edit users" permission must not become an account takeover). `POST /api/users/admins` and `/users/:id/admin-access` stay, for full Super Admins only.
- `GET /api/admin/attention` and the portal search only list what the member may open. `/auth/me` and sign-in carry `adminAccess { full, roleKey, roleName, permissions, paused }` for the website's menus.
- There is no admin permission for product moderation: listings go live when the seller is verified (`sellers.manage`). `users.edit`, `escrow.manage`, `reconcile.run` and `subscriptions.manage` guard real endpoints that the website has no button for yet.

## Conventions

- Errors are `{ message }` in plain words people can act on (`middleware/friendlyErrors.js` adds a support reference to 5xx errors).
- Throw `Object.assign(new Error(msg), { statusCode })` from services. Controllers send `error.statusCode || 500`.
- Uploads (`routes/upload.routes.js`) go through multer. Each file's first bytes must match its declared image type, and `utils/imageMetadata.js` strips its EXIF data, GPS included, before saving.
- Rate limits (`middleware/rateLimits.js`) are per client IP, so a server behind Caddy needs `TRUST_PROXY=1` (a live server warns without it). Password sign-in only counts wrong attempts (`skipSuccessfulRequests`); Google sign-in counts every call because it can create an account. `RATE_LIMITS=on` turns the limits on inside a test (`tests/rateLimits.test.js`).
- Admin changes are written to the audit log by `middleware/adminAudit.js`. Add a line there for each new admin endpoint.
