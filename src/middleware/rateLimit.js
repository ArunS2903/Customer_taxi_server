'use strict';

const rateLimit = require('express-rate-limit');
const { env } = require('../config/env');

/**
 * Rate limiters. The envelope matches the error middleware so the client
 * handles a 429 from here exactly like any other failure.
 *
 * Limits are relaxed in development so testing the OTP flow by hand does not
 * lock you out of your own server.
 */
function handler(req, res) {
  res.status(429).json({
    success: false,
    message: 'Too many requests. Please slow down and try again shortly.',
    code: 'RATE_LIMITED',
  });
}

const common = {
  standardHeaders: true,
  legacyHeaders: false,
  handler,
};

/** Broad ceiling for the whole API, to blunt scraping and runaway clients. */
const globalLimiter = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  limit: env.isProduction ? 120 : 1000,
});

/** Login / register / refresh: tight, because these are credential endpoints. */
const authLimiter = rateLimit({
  ...common,
  windowMs: 15 * 60 * 1000,
  limit: env.isProduction ? 20 : 200,
  // Counts failures only, so a customer who logs in successfully is not
  // penalised for having retried a typo.
  skipSuccessfulRequests: true,
});

/**
 * OTP sending. Deliberately stricter than authLimiter because each request
 * costs real money, and keyed on the destination number rather than the IP so
 * one number cannot be pestered from a pool of addresses.
 */
const otpLimiter = rateLimit({
  ...common,
  windowMs: 60 * 60 * 1000,
  limit: env.isProduction ? 10 : 100,
  keyGenerator: (req) => {
    const destination = req.body?.phone || req.body?.email || '';
    return destination ? `otp:${String(destination).toLowerCase()}` : `otp-ip:${req.ip}`;
  },
  handler: (req, res) => {
    res.status(429).json({
      success: false,
      message: 'Too many verification codes requested. Please try again later.',
      code: 'OTP_LIMIT_REACHED',
    });
  },
});

/**
 * Admin sign-in. Tighter than the customer authLimiter and keyed on the
 * submitted identifier as well as the IP, so an attacker spraying one username
 * from many addresses is throttled, and a shared office IP does not lock out
 * every colleague because one person mistyped.
 *
 * This sits in front of the per-account lockout in the Admin model, not in
 * place of it: the limiter blunts volume, the lockout protects one account.
 */
const adminLoginLimiter = rateLimit({
  ...common,
  windowMs: 15 * 60 * 1000,
  limit: env.isProduction ? 10 : 100,
  // Successful sign-ins do not count, so a correct password after a typo is
  // not penalised.
  skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    const identifier = String(req.body?.identifier || '').toLowerCase().trim();
    return identifier ? `admin-login:${identifier}|${req.ip}` : `admin-login-ip:${req.ip}`;
  },
});

/**
 * Admin sign-up and password-reset starts. Each one sends an email, so this is
 * keyed on the address rather than the IP.
 */
const adminOtpLimiter = rateLimit({
  ...common,
  windowMs: 60 * 60 * 1000,
  limit: env.isProduction ? 10 : 100,
  keyGenerator: (req) => {
    const email = String(req.body?.email || '').toLowerCase().trim();
    return email ? `admin-otp:${email}` : `admin-otp-ip:${req.ip}`;
  },
  handler: (req, res) => {
    res.status(429).json({
      success: false,
      message: 'Too many verification codes requested. Please try again later.',
      code: 'OTP_LIMIT_REACHED',
    });
  },
});

/**
 * Everything else under /admin/*. Looser than the customer global limiter
 * because a dashboard legitimately fires several requests per page, but still
 * a ceiling on a runaway client or a scripted scrape of the logs.
 */
const adminApiLimiter = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  limit: env.isProduction ? 300 : 2000,
});

/** Vehicle image uploads, which are the most expensive admin write. */
const adminUploadLimiter = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  limit: env.isProduction ? 30 : 200,
});

/** Booking creation, so a buggy client cannot flood the dispatch queue. */
const bookingLimiter = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  limit: env.isProduction ? 10 : 100,
});

/**
 * Meta WhatsApp webhook ceiling. Higher than globalLimiter because delivery
 * status updates arrive in bursts from Meta's shared egress IPs.
 */
const webhookLimiter = rateLimit({
  ...common,
  windowMs: 60 * 1000,
  limit: env.isProduction ? 600 : 5000,
});

module.exports = {
  globalLimiter,
  authLimiter,
  otpLimiter,
  bookingLimiter,
  webhookLimiter,
  adminLoginLimiter,
  adminOtpLimiter,
  adminApiLimiter,
  adminUploadLimiter,
};
