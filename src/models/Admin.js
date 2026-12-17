'use strict';

const mongoose = require('mongoose');
const {
  ADMIN_ROLE,
  ADMIN_ROLE_VALUES,
  ADMIN_STATUS,
  ADMIN_STATUS_VALUES,
} = require('../constants/admin');

/**
 * An operator of the Admin Web Application. Stored in the `admins` collection
 * of the same database the customer app uses, so a change made in the panel is
 * visible to the API immediately.
 *
 * Deliberately separate from Customer: an admin has no bookings, no saved
 * addresses and no phone-based login, and keeping the collections apart means a
 * customer access token can never resolve to an admin (see middleware/adminAuth).
 */
const adminSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, minlength: 2, maxlength: 80 },

    username: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      minlength: 3,
      maxlength: 32,
      match: [/^[a-z0-9._-]+$/, 'Username can only contain letters, numbers, dots, underscores and hyphens.'],
    },

    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      maxlength: 160,
      match: [/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, 'Email address is not valid.'],
    },

    /**
     * A contact number for the person, not a credential.
     *
     * Optional, and no index: an admin signs in with a username or an email
     * address, never with this, so two colleagues sharing an office landline
     * is not a conflict worth refusing. Stored in E.164 like the customer's,
     * so the two collections can be read by one person without translating
     * between formats.
     */
    phone: {
      type: String,
      trim: true,
      default: null,
      match: [/^\+[1-9]\d{7,14}$/, 'Mobile number must include the country code, e.g. +919876543210.'],
    },

    // `select: false` keeps the hash out of every ordinary query result; the
    // login controller asks for it explicitly with .select('+passwordHash').
    passwordHash: { type: String, required: true, select: false },

    role: {
      type: String,
      enum: ADMIN_ROLE_VALUES,
      default: ADMIN_ROLE.ADMIN,
      index: true,
    },

    status: {
      type: String,
      enum: ADMIN_STATUS_VALUES,
      default: ADMIN_STATUS.PENDING,
      index: true,
    },

    isEmailVerified: { type: Boolean, default: false },

    lastLoginAt: { type: Date, default: null },

    // Brute-force throttle. `lockUntil` in the future blocks login outright;
    // the counter resets on the next successful sign-in.
    failedLoginAttempts: { type: Number, default: 0 },
    lockUntil: { type: Date, default: null },

    /**
     * SHA-256 of the current refresh token. One slot per admin, so refreshing
     * invalidates the previous token and signing in elsewhere ends this
     * session - an admin panel does not need concurrent device sessions, and a
     * single slot makes a stolen token short-lived.
     */
    refreshTokenHash: { type: String, default: null, select: false },

    // Bumped on password reset so already-issued access tokens stop verifying
    // before their 15-minute expiry.
    tokenVersion: { type: Number, default: 0 },

    // Who let this account in, for the Admin Users page.
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    approvedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

adminSchema.index({ createdAt: -1 });

adminSchema.virtual('isLocked').get(function isLocked() {
  return Boolean(this.lockUntil && this.lockUntil.getTime() > Date.now());
});

/** True when this account is allowed to sign in right now. */
adminSchema.virtual('canSignIn').get(function canSignIn() {
  return this.status === ADMIN_STATUS.ACTIVE && this.isEmailVerified && !this.isLocked;
});

/** Shape returned to the admin frontend. Never includes any hash. */
adminSchema.methods.toPublicJSON = function toPublicJSON() {
  return {
    id: this._id.toString(),
    name: this.name,
    username: this.username,
    email: this.email,
    phone: this.phone || null,
    role: this.role,
    status: this.status,
    isEmailVerified: this.isEmailVerified,
    isSuperAdmin: this.role === ADMIN_ROLE.SUPER_ADMIN,
    lastLoginAt: this.lastLoginAt,
    approvedAt: this.approvedAt,
    createdAt: this.createdAt,
    updatedAt: this.updatedAt,
  };
};

module.exports = mongoose.model('Admin', adminSchema);
