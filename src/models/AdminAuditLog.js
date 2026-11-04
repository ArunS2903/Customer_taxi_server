'use strict';

const mongoose = require('mongoose');
const { AUDIT_ACTION_VALUES } = require('../constants/admin');

/**
 * What admins do, kept in its own collection rather than mixed into
 * ActivityLog. Two reasons: the Activity Logs page is about customer usage and
 * would be noisy with staff actions, and an audit trail of privileged actions
 * wants different retention from analytics data.
 *
 * Append-only. Nothing in the admin API updates or deletes a row here.
 */
const adminAuditLogSchema = new mongoose.Schema(
  {
    adminId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Admin',
      default: null,
      index: true,
    },

    // Denormalised so a row still reads correctly after the admin is deleted.
    adminName: { type: String, trim: true, default: null },
    adminUsername: { type: String, trim: true, lowercase: true, default: null },
    adminRole: { type: String, trim: true, default: null },

    action: { type: String, enum: AUDIT_ACTION_VALUES, required: true, index: true },

    // What was acted on: 'admin' | 'vehicle' | 'booking' | 'customer' | 'auth'.
    targetType: { type: String, trim: true, maxlength: 32, default: null },
    targetId: { type: String, trim: true, maxlength: 64, default: null },
    // Human-readable handle for the target, e.g. a booking code or a plate.
    targetLabel: { type: String, trim: true, maxlength: 160, default: null },

    // Before / after for a status or role change, so the trail explains itself.
    changes: { type: mongoose.Schema.Types.Mixed, default: {} },

    ip: { type: String, trim: true, maxlength: 64, default: null },
    userAgent: { type: String, trim: true, maxlength: 300, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

adminAuditLogSchema.index({ createdAt: -1 });
adminAuditLogSchema.index({ action: 1, createdAt: -1 });

adminAuditLogSchema.methods.toAdminJSON = function toAdminJSON() {
  return {
    id: this._id.toString(),
    admin: {
      id: this.adminId ? this.adminId.toString() : null,
      name: this.adminName || null,
      username: this.adminUsername || null,
      role: this.adminRole || null,
    },
    action: this.action,
    target: {
      type: this.targetType || null,
      id: this.targetId || null,
      label: this.targetLabel || null,
    },
    changes: this.changes || {},
    ip: this.ip || null,
    createdAt: this.createdAt,
  };
};

module.exports = mongoose.model('AdminAuditLog', adminAuditLogSchema);
