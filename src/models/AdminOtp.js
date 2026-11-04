'use strict';

const mongoose = require('mongoose');
const { ADMIN_OTP_PURPOSE_VALUES } = require('../constants/admin');

/**
 * One-time codes for admin sign-up verification and password reset.
 *
 * Kept apart from the customer Otp collection so the admin flow cannot be
 * starved by a customer hitting the per-destination hourly cap, and so the
 * customer OTP purpose enum stays untouched. The policy limits themselves are
 * the same OTP_* environment variables.
 *
 * Only a SHA-256 digest of the code is stored, and the document is removed by
 * a TTL index once `expiresAt` passes.
 */
const adminOtpSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, trim: true, lowercase: true },

    purpose: { type: String, enum: ADMIN_OTP_PURPOSE_VALUES, required: true },

    otpHash: { type: String, required: true },

    attempts: { type: Number, default: 0 },
    maxAttempts: { type: Number, required: true },

    expiresAt: { type: Date, required: true },
    resendAfter: { type: Date, required: true },

    consumedAt: { type: Date, default: null },

    // Short-lived handle returned on a successful verify, so "verify the code"
    // and "set my new password" can be two requests without leaving the
    // account open in between.
    verificationToken: { type: String, default: null, select: false },
    verificationTokenExpiresAt: { type: Date, default: null },

    requestIp: { type: String, trim: true },
    userAgent: { type: String, trim: true, maxlength: 300 },
  },
  { timestamps: true }
);

// Mongo reaps the document ~60s after expiresAt. Expiry is still checked in
// code, because the reaper is not instantaneous.
adminOtpSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
adminOtpSchema.index({ email: 1, purpose: 1, createdAt: -1 });

adminOtpSchema.methods.isExpired = function isExpired() {
  return this.expiresAt.getTime() <= Date.now();
};

adminOtpSchema.methods.isUsable = function isUsable() {
  return !this.consumedAt && !this.isExpired() && this.attempts < this.maxAttempts;
};

module.exports = mongoose.model('AdminOtp', adminOtpSchema);
