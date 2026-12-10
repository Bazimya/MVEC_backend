// Request limits for endpoints attackers like to hammer: guessing passwords
// or codes, creating accounts, and spamming payment prompts or orders.
// Limits are per client IP. BEHIND A PROXY (Caddy, a load balancer) TRUST_PROXY=1
// MUST be set, or every visitor shares the proxy's address and therefore ONE
// budget: five sign-ups an hour for the whole site. Tests run with NODE_ENV=test
// and skip the limits (RATE_LIMITS=on turns them back on for a test of the limits
// themselves); RATE_LIMITS=off skips them for local end-to-end runs (never in production).
const { isLive, isTest, loginLockoutEnabled } = require("../config/env");
const rateLimit = require("express-rate-limit");

const make = (windowMinutes, limit, message, { applies = () => true, ...options } = {}) =>
  rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    limit,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    skip: () => (process.env.RATE_LIMITS !== "on" && (isTest() || (process.env.RATE_LIMITS === "off" && !isLive()))) || !applies(),
    message: { message },
    ...options,
  });

const REGISTER_MESSAGE = "Too many accounts created from this connection. Try again later.";
// ONE allowance for sign-ups from a public IP address, shared by EVERY account type (buyer,
// vendor, supplier, affiliate, rider): 150 an hour, a hard maximum. A company, a school or a
// mobile network sits behind one address, so the number is generous; it exists to stop scripts,
// not people. It is a single limiter instance used by both sign-up routes, so the types can
// never add up to more than 150. In memory, per client IP: a backend restart resets it.
const REGISTER_PER_HOUR = 150;
const registerNetwork = make(60, REGISTER_PER_HOUR, REGISTER_MESSAGE);
// Requests with a missing or invalid role create no account (the controller refuses them), so
// they have a small allowance of their own and can't use up the 150 real sign-ups.
const registerFallback = make(60, 30, REGISTER_MESSAGE);

// POST /api/auth/register: valid account types share registerNetwork (a staff invitation
// always makes a buyer); everything else lands in registerFallback. Every request is in
// exactly one limiter, so none skips the limit.
const SELF_SERVICE_ROLES = new Set(["buyer", "affiliate", "vendor", "supplier"]);
function registerByRole(req, res, next) {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const role = body.staffInviteToken ? "buyer" : body.role;
  return (typeof role === "string" && SELF_SERVICE_ROLES.has(role) ? registerNetwork : registerFallback)(req, res, next);
}

module.exports = {
  // Wrong passwords: 10 tries per 15 minutes. Always on for a live server; a
  // development server skips it so testers can retry at once (LOGIN_LOCKOUT=on
  // turns it back on there). A sign-in that works doesn't use up the budget, so
  // people logging in correctly can never lock each other (or themselves) out.
  login: make(15, 10, "Too many sign-in attempts. Wait 15 minutes and try again.", { applies: () => loginLockoutEnabled(), skipSuccessfulRequests: true }),
  // Google sign-in can create an account (a first-time Google user), so every call counts,
  // successful or not. Same lockout switch as the password sign-in.
  googleLogin: make(15, 10, "Too many sign-in attempts. Wait 15 minutes and try again.", { applies: () => loginLockoutEnabled() }),
  // Account creation: 150 an hour per public IP address across all account types (see above).
  registerNetwork,
  registerFallback,
  registerByRole,
  // Codes sent by SMS or email cost money and can be abused: 5 per 15 minutes.
  sendCode: make(15, 5, "Too many codes requested. Wait 15 minutes and try again."),
  // Code guessing: 10 per 15 minutes on top of the per-code attempt limit.
  verifyCode: make(15, 10, "Too many attempts. Wait 15 minutes and try again."),
  // Payment prompts and orders: 20 per 10 minutes.
  payment: make(10, 20, "Too many payment attempts. Wait a few minutes and try again."),
  checkout: make(10, 20, "Too many orders placed in a short time. Wait a few minutes and try again."),
  // Reviews, problem reports and similar writes.
  // Address search (OpenStreetMap allows little traffic): 60 per 5 minutes.
  geocode: make(5, 60, "Too many address searches. Wait a moment and try again."),
  // Banner views and clicks from the home page: 300 per 5 minutes (a busy shared connection still fits).
  adTrack: make(5, 300, "Too many requests. Try again in a moment."),
  write: make(10, 30, "You are doing that too often. Wait a few minutes and try again."),
};
