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

## "Advertise here" (`services/adBooking.service.js`, `/api/ad-bookings`)

- This is separate from the pay-per-click campaigns (`advertising.service.js`). A vendor or supplier books one product with its own banner title and description, and pays the flat `adPrice` (admin setting, default 5,000 RWF) by MTN or Airtel mobile money (standalone payment, purpose `AD_BOOKING`). Every ad shows 5 seconds per turn (`utils/adPricing.js`, `SLIDE_SECONDS`); the client never sets the price or the time.
- A verified payment makes the booking LIVE in the home hero (`GET /api/advertisements?placement=HOMEPAGE_HERO`) for `adDays` (default 7). Ikiguzi can pause, remove, or reject it, which refunds the paying number through `disbursement.queue`. Older bookings with no `displaySeconds` still wait in PAID for an admin.
- Sellers manage their own ads: `PATCH /api/ad-bookings/:id` edits title, description or product (the product's picture is the ad's picture) while the ad is AWAITING_PAYMENT, LIVE or PAUSED, and never changes status, price or dates, so it can't skip payment or undo Ikiguzi's pause. `DELETE /api/ad-bookings/:id` cancels an unpaid ad, or ends a LIVE/PAUSED one now (ENDED, fee earned, no refund: only Ikiguzi refunds). The record is kept. The hero feed shows one ad per product.
- Ledger: when paid, BUYER_PAYMENTS → ESCROW_HOLDING. When the ad ends or is removed, ESCROW_HOLDING → PLATFORM_REVENUE (`AD_PLACEMENT_FEE`); older bookings earned it on approval. On rejection, ESCROW_HOLDING → BUYER_REFUND_HOLD.
- `admin.ops getAttention` also counts riders waiting for approval, returns waiting on Ikiguzi, late rider pickups, ready parcels with no rider for 30 minutes, and paid ad bookings.

## Money

- The buyer pays Ikiguzi, and the money sits in escrow. `services/payment.service.js` locks one settlement per order item, plus one commission-free settlement per parcel's delivery fee.
- `services/handover.service.js` is the only place a seller's money is released after delivery. Sellers, admins (`PATCH /orders/:id/deliver`) and riders all go through it, each with the buyer's 6-digit `deliveryOtp`, which locks after 5 wrong tries.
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
- Riders hear nothing when the buyer pays (`orderPaid` only nudges sellers with no pin). When the seller marks its part PROCESSING, `sellerStarted` creates a `Delivery` for each rider parcel with `readyAt: null` and offers it, so a rider can head over while the seller packs it. When the seller marks its part READY_FOR_SHIPMENT, `createForOrder` sets `readyAt` (`markReady`), or creates the job if none exists (cash on delivery, older orders).
- A rider who accepted early follows the seller's steps. `sellerStepped` tells them about each one, and `markReady` tells them to collect, by SMS too. `serialize` returns `ready`, `waitingForSeller` and `progress`, a timeline from order placed to delivered. Picking up is refused until `readyAt` (`PARCEL_NOT_READY`). The late-pickup clock counts from the later of accepting and ready.
- Before pickup a rider can hand a parcel back (`POST /api/rider/deliveries/:id/release`). A seller's parcel can take hours to be ready, so a rider is never stuck holding one.
- Offers go to approved, online riders with a fresh position within the radius, nearest first.
- First to accept wins. A decline is never offered to that rider again, and unanswered offers re-dispatch every minute (`workers/slaWorker.js`).
- Steps are ASSIGNED → PICKED_UP → OUT_FOR_DELIVERY, then `confirm` with the buyer's code.
- Sellers can't move a rider parcel to shipped or out for delivery. The order follows the rider.
- Going offline hands parcels not yet picked up back to the pool.
- Store rider delivery is on by default once a store has a pin (`riderDelivery` default true). A buyer with no door pin is pinned from the typed address (`geocode.approximate`: street, sector, district, then sector, then district; off in tests unless `enableInTests()`, off with `GEOCODER_URL=off`), so the parcel still goes to riders. Without a store pin, or when the search finds nothing, checkout falls back to the seller delivering; `nudgePinless` tells the seller to pin the store.
- Wake-ups (`wakeRiders`, every dispatch): approved riders not offered by live position but last seen within range (twice the range when nobody is in range), or working the store's district (`riders.districts`; the store's district comes from its address or, via `geocode.districtOf`, from its pin), are notified once per parcel (`deliveries.alerted`) and may take it. Offer notifications link to `/delivery/offers/:id` (`GET /api/rider/deliveries/:id`).
- No rider after `DELIVERY_SELLER_FALLBACK_MINUTES` (10, `checkUnclaimed` every minute): the seller is told once (`sellerAlertedAt`) and may `POST /api/orders/vendor/:id/self-deliver` while no rider has accepted. The parcel becomes STANDARD and its fee goes to the seller.
- Maps (`/api/geo`): `GET /search?q=` turns a street into pins in Rwanda (Nominatim, one request a second, cached a day; `GEOCODER_URL`, `GEOCODER_USER_AGENT`). `POST /me {lat,lng}` (sign-in prompt) fills only empty pins: buyer default address, seller/supplier primary store (riders on), rider position; also `preferences.lastPin`.
- Phone codes (`config/phoneCodes.js`, `GET /api/auth/phone-codes`): required only with a real SMS provider (Pindo, Africa's Talking) or `PHONE_CODES=on` (tests set it on). Off: guests check out with their number alone (never into an account with a password: 409 `SIGN_IN_REQUIRED`), "follow my order" needs the phone and an order number, riders register with `{ phone, password }` and sign in with the password.
- Guest verify with `track: true` (signed-out "follow my order") answers 404 for a number with no account instead of creating one.
- Late pickup (`checkLatePickups`, every minute): `DELIVERY_PICKUP_MINUTES` after accepting, the rider is reminded `DELIVERY_PICKUP_WARN_MINUTES` before, flagged at the deadline (rider and admins told), and the parcel goes to another rider `DELIVERY_PICKUP_REASSIGN_MINUTES` after it. Admins can hand a parcel back sooner (`POST /api/admin/deliveries/:id/release`).

**Live tracking (`services/tracking.service.js`)**
- Each GPS fix (`PATCH /api/rider/location`) can carry heading, speed and accuracy.
- `GET /api/orders/:id/live` shows the rider, road route, distance and ETA to the buyer, the seller (its own parcels) and admins. `GET /api/rider/deliveries/:id/navigation` adds turn-by-turn steps. `GET /api/admin/deliveries` lists every parcel on the way.
- Routes come from OSRM (`OSRM_URL`, OpenStreetMap roads, about one call a second, cached), and fall back to straight lines when it's empty or down. Tests set it empty.

**Accounts**
- Riders sign up with a phone code: `POST /auth/send-otp` → `POST /auth/verify-otp` with `role: "delivery"` → `POST /api/rider/register`. The website (`/signup`, "Delivery worker") and the app (`/rider`) both use this. Riders choose a password at sign-up and sign in with phone and password like everyone else, or with a phone code (`purpose: "login"`). Riders from before this have a random password and `lastPasswordChangeAt: null`. For them `hasPassword` is false, and `change-password` lets them set a first one without a current password. Google sign-up never creates riders.
- Self sign-ups wait for admin approval (`/api/admin/riders`). An admin's "Add courier" creates an approved rider.
- Before accepting, a rider sees only the pickup area and fee. The buyer's name, phone and pin appear once the job is theirs.

## Locations

- Supplier stores have a pickup pin and `riderDelivery`, like vendor stores. The primary store's pin is copied to the supplier's buyer-facing shop (`supplierStore.syncShopPickup`, and `supplierRetail.ensureShop`).
- Riders pick one of Rwanda's 30 districts (`riders.district/province`, `PATCH /api/rider/area`, `config/rwandaLocations.js`). Offers still go by live GPS.
- Products sent to clients carry `bulkSeller: true` when the seller is a supplier account (product.controller `plain`).

## Conventions

- Errors are `{ message }` in plain words people can act on (`middleware/friendlyErrors.js` adds a support reference to 5xx errors).
- Throw `Object.assign(new Error(msg), { statusCode })` from services. Controllers send `error.statusCode || 500`.
- Uploads (`routes/upload.routes.js`) go through multer. Each file's first bytes must match its declared image type, and `utils/imageMetadata.js` strips its EXIF data, GPS included, before saving.
- Admin changes are written to the audit log by `middleware/adminAudit.js`. Add a line there for each new admin endpoint.
