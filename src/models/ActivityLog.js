'use strict';

const mongoose = require('mongoose');
const { ACTIVITY_ACTION_VALUES } = require('../constants/admin');

/**
 * What customers do in the app, for the admin Activity Logs page.
 *
 * Written best-effort from the auth, profile and booking controllers: a failed
 * log write must never fail the customer's request, so every call site goes
 * through services/activityLog.service.js, which swallows its own errors.
 *
 * `metadata` is a free-form bag, but see the redaction list in the service -
 * passwords, OTP codes and tokens are stripped before anything is stored.
 */
const activityLogSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Customer',
      default: null,
      index: true,
    },

    // Denormalised so the log table can render without a join, and so a row
    // survives the customer deleting their account.
    customerName: { type: String, trim: true, default: null },
    customerPhone: { type: String, trim: true, default: null },
    customerEmail: { type: String, trim: true, lowercase: true, default: null },

    action: { type: String, enum: ACTIVITY_ACTION_VALUES, required: true, index: true },

    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },

    ip: { type: String, trim: true, maxlength: 64, default: null },
    userAgent: { type: String, trim: true, maxlength: 300, default: null },
    // 'android' | 'ios' | 'web' | 'unknown', parsed from the user agent.
    platform: { type: String, trim: true, maxlength: 20, default: 'unknown' },
  },
  {
    // `updatedAt` is meaningless for an append-only log.
    timestamps: { createdAt: true, updatedAt: false },
  }
);

// Drives the log table (newest first), the per-customer filter, and the
// action + date-range filters behind the dashboard cards and the 30-day chart.
activityLogSchema.index({ createdAt: -1 });
activityLogSchema.index({ userId: 1, createdAt: -1 });
activityLogSchema.index({ action: 1, createdAt: -1 });

activityLogSchema.methods.toAdminJSON = function toAdminJSON() {
  return {
    id: this._id.toString(),
    customer: {
      id: this.userId ? this.userId.toString() : null,
      name: this.customerName || null,
      phone: this.customerPhone || null,
      email: this.customerEmail || null,
    },
    action: this.action,
    metadata: this.metadata || {},
    ip: this.ip || null,
    userAgent: this.userAgent || null,
    platform: this.platform || 'unknown',
    createdAt: this.createdAt,
  };
};

module.exports = mongoose.model('ActivityLog', activityLogSchema);
