'use strict';

const mongoose = require('mongoose');

/**
 * What the panel needs to tell the admins about: a booking came in, a customer
 * says they have paid, a booking was cancelled.
 *
 * Separate from `Notification` for the same reason `AdminAuditLog` is separate
 * from `ActivityLog`: that collection is addressed to one customer, with a
 * required `customerId`, push tokens and a per-customer read flag. An admin
 * notice is addressed to *the staff*, is read by whoever is on shift, and must
 * not be mixed into a customer's in-app history.
 *
 * Read state is per admin rather than global. A shared "read" flag would mean
 * the first person in each morning silently clears the overnight bookings for
 * everyone else, which defeats the point of having a queue.
 */

const ADMIN_NOTIFICATION_TYPE = {
  BOOKING_CREATED: 'booking_created',
  BOOKING_CANCELLED: 'booking_cancelled',
  BOOKING_STATUS: 'booking_status',
  DRIVER_ALLOCATED: 'driver_allocated',
  PAYMENT_SUBMITTED: 'payment_submitted',
  PAYMENT_VERIFIED: 'payment_verified',
};

const ADMIN_NOTIFICATION_TYPE_VALUES = Object.values(ADMIN_NOTIFICATION_TYPE);

const adminNotificationSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: ADMIN_NOTIFICATION_TYPE_VALUES,
      required: true,
      index: true,
    },

    title: { type: String, required: true, trim: true, maxlength: 160 },
    body: { type: String, required: true, trim: true, maxlength: 600 },

    /**
     * Whether this needs somebody to do something, as opposed to being news.
     * A submitted payment waiting for verification does; a verified one does
     * not. Lets the panel show a count that means "your queue" rather than
     * "things that happened".
     */
    actionRequired: { type: Boolean, default: false, index: true },

    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Booking',
      default: null,
      index: true,
    },
    bookingCode: { type: String, trim: true, default: null },

    /**
     * The booking details the spec asks an admin to receive: who booked, their
     * number, which vehicle, when, and how much. Denormalised so the
     * notification list renders without loading every booking, and so the
     * notice still reads correctly after the booking is edited.
     */
    details: {
      customerName: { type: String, trim: true, default: null },
      customerPhone: { type: String, trim: true, default: null },
      vehicleName: { type: String, trim: true, default: null },
      registrationNumber: { type: String, trim: true, default: null },
      hireStartAt: { type: Date, default: null },
      hireEndAt: { type: Date, default: null },
      pickupAddress: { type: String, trim: true, default: null },
      destinationAddress: { type: String, trim: true, default: null },
      amount: { type: Number, default: null },
      currencySymbol: { type: String, default: '₹', maxlength: 4 },
      paymentMethod: { type: String, trim: true, default: null },
      paymentStatus: { type: String, trim: true, default: null },
      bookingStatus: { type: String, trim: true, default: null },
      transactionId: { type: String, trim: true, default: null },
    },

    /** Admins who have read it. Absence from this list is what "unread" means. */
    readBy: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Admin' }],
      default: [],
    },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

adminNotificationSchema.index({ createdAt: -1 });
// Drives the unread badge: "not read by me", newest first.
adminNotificationSchema.index({ readBy: 1, createdAt: -1 });

/**
 * `adminId` decides the `isRead` flag, so the same row reads differently for
 * two admins - which is the whole reason read state is a list.
 */
adminNotificationSchema.methods.toAdminJSON = function toAdminJSON(adminId) {
  const mine = adminId
    ? (this.readBy || []).some((id) => id.toString() === adminId.toString())
    : false;

  return {
    id: this._id.toString(),
    type: this.type,
    title: this.title,
    body: this.body,
    actionRequired: Boolean(this.actionRequired),
    bookingId: this.bookingId ? this.bookingId.toString() : null,
    bookingCode: this.bookingCode || null,
    details: {
      customerName: this.details?.customerName || null,
      customerPhone: this.details?.customerPhone || null,
      vehicleName: this.details?.vehicleName || null,
      registrationNumber: this.details?.registrationNumber || null,
      hireStartAt: this.details?.hireStartAt || null,
      hireEndAt: this.details?.hireEndAt || null,
      pickupAddress: this.details?.pickupAddress || null,
      destinationAddress: this.details?.destinationAddress || null,
      amount: this.details?.amount ?? null,
      currencySymbol: this.details?.currencySymbol || '₹',
      paymentMethod: this.details?.paymentMethod || null,
      paymentStatus: this.details?.paymentStatus || null,
      bookingStatus: this.details?.bookingStatus || null,
      transactionId: this.details?.transactionId || null,
    },
    isRead: mine,
    createdAt: this.createdAt,
  };
};

const AdminNotification = mongoose.model('AdminNotification', adminNotificationSchema);

AdminNotification.TYPE = ADMIN_NOTIFICATION_TYPE;
AdminNotification.TYPE_VALUES = ADMIN_NOTIFICATION_TYPE_VALUES;

module.exports = AdminNotification;
