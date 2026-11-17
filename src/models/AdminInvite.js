'use strict';

const mongoose = require('mongoose');
const { ADMIN_ROLE, ADMIN_ROLE_VALUES } = require('../constants/admin');

/**
 * An email address a super admin has approved to create a panel account.
 *
 * Why this exists alongside ADMIN_ALLOWED_EMAILS
 * ----------------------------------------------
 * The environment variable was the original gate, and it still works: it is
 * the bootstrap, the thing that lets the very first account in before there is
 * anybody to approve anyone. But it is a deployment artefact. Adding a
 * colleague meant editing a file on the server and restarting the process,
 * which is not something an operator can do from the panel at four in the
 * afternoon, and which loses the record of who approved whom.
 *
 * So the two are read together. `isAllowedEmail` in the admin auth controller
 * passes an address if the env list has it OR an invitation here is pending.
 * The env list stays the emergency door; this collection is the normal one.
 *
 * What the invitation does and does not grant
 * -------------------------------------------
 * It unlocks the sign-up form for exactly one address - which is what makes
 * the app's "Create one" link appear for that address and nobody else. It does
 * not make the resulting account usable: that still needs the email OTP, and
 * then a super admin's approval, exactly as before. An invitation is
 * permission to apply, not permission to act.
 */
const adminInviteSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      maxlength: 160,
      match: [/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, 'Email address is not valid.'],
    },

    /** Optional, for the invitations list - who this address belongs to. */
    name: { type: String, trim: true, maxlength: 80, default: null },

    /** The role the account will be given when a super admin approves it. */
    role: { type: String, enum: ADMIN_ROLE_VALUES, default: ADMIN_ROLE.ADMIN },

    status: {
      type: String,
      enum: ['pending', 'registered', 'revoked'],
      default: 'pending',
      index: true,
    },

    note: { type: String, trim: true, maxlength: 300, default: null },

    invitedByAdminId: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    // Denormalised so the list renders without a join and survives the
    // inviting admin's account being deleted.
    invitedByName: { type: String, trim: true, default: null },

    /** Set when the invited address actually completed sign-up. */
    registeredAt: { type: Date, default: null },
    registeredAdminId: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },

    revokedAt: { type: Date, default: null },
    revokedByAdminId: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },

    /**
     * Optional expiry. Null means the invitation stands until it is used or
     * revoked, which is the common case for a small operator adding one
     * colleague; a date is there for anyone who wants invitations to lapse.
     */
    expiresAt: { type: Date, default: null },
  },
  { timestamps: true }
);

adminInviteSchema.index({ createdAt: -1 });

/** True when this invitation can still be used to open the sign-up form. */
adminInviteSchema.methods.isUsable = function isUsable() {
  if (this.status !== 'pending') return false;
  if (this.expiresAt && this.expiresAt.getTime() <= Date.now()) return false;
  return true;
};

/**
 * Finds a usable invitation for an address.
 *
 * Expiry is applied here rather than relying on a TTL index, because a lapsed
 * invitation should stay visible in the list - an operator wants to see that
 * they invited someone and the invitation ran out, not find the row silently
 * gone.
 */
adminInviteSchema.statics.findUsable = function findUsable(email) {
  const now = new Date();
  return this.findOne({
    email: String(email || '').toLowerCase().trim(),
    status: 'pending',
    $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
  });
};

adminInviteSchema.methods.toAdminJSON = function toAdminJSON() {
  const expired = Boolean(this.expiresAt && this.expiresAt.getTime() <= Date.now());

  return {
    id: this._id.toString(),
    email: this.email,
    name: this.name || null,
    role: this.role,
    // `expired` is reported separately from `status` so the panel can show a
    // lapsed invitation as lapsed rather than as still pending.
    status: this.status,
    expired,
    isUsable: this.status === 'pending' && !expired,
    note: this.note || null,
    invitedBy: this.invitedByName || null,
    invitedAt: this.createdAt,
    registeredAt: this.registeredAt || null,
    revokedAt: this.revokedAt || null,
    expiresAt: this.expiresAt || null,
  };
};

module.exports = mongoose.model('AdminInvite', adminInviteSchema);
