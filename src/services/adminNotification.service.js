'use strict';

const Admin = require('../models/Admin');
const AdminNotification = require('../models/AdminNotification');
const { ADMIN_STATUS } = require('../constants/admin');
const logger = require('../config/logger');
const emailProvider = require('./email.provider');
const emailTemplate = require('./emailTemplate.service');
const socket = require('./socket');

/**
 * Notices for the admin panel.
 *
 * Every function is best-effort and never throws into the caller, exactly like
 * activityLog.service: a customer's booking must not fail because the staff
 * notification could not be written. Call sites use `void record(...)` without
 * a catch.
 *
 * Persist first, then emit. The row is what the panel's notification list reads
 * on load, so a socket that was not connected costs immediacy and nothing else.
 */

/** The booking fields an admin needs in the notice itself. */
function detailsOf(booking) {
  return {
    customerName: booking.customerName || null,
    customerPhone: booking.customerPhone || null,
    vehicleName: booking.vehicle?.name || booking.vehicleTypeName || null,
    registrationNumber: booking.vehicle?.registrationNumber || null,
    hireStartAt: booking.hire?.startAt || null,
    hireEndAt: booking.hire?.endAt || null,
    pickupAddress: booking.pickup?.address || null,
    destinationAddress: booking.destination?.address || null,
    amount: booking.payment?.amount ?? booking.displayFare ?? null,
    currencySymbol: booking.payment?.currencySymbol || booking.fareBreakdown?.currencySymbol || '₹',
    paymentMethod: booking.paymentMethod || null,
    paymentStatus: booking.paymentStatus || null,
    bookingStatus: booking.bookingStatus || null,
    transactionId: booking.payment?.transactionId || null,
  };
}

function money(booking) {
  const details = detailsOf(booking);
  if (details.amount == null) return '';
  return `${details.currencySymbol}${details.amount}`;
}

/** A hire period as "12 Nov - 15 Nov", or null for a legacy trip booking. */
function period(booking) {
  if (!booking.hire?.startAt || !booking.hire?.endAt) return null;

  const format = (date) =>
    new Date(date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

  return `${format(booking.hire.startAt)} - ${format(booking.hire.endAt)}`;
}

const templates = {
  bookingCreated: (booking) => {
    const details = detailsOf(booking);
    const span = period(booking);

    return {
      type: AdminNotification.TYPE.BOOKING_CREATED,
      // Action required: somebody has to confirm the booking.
      actionRequired: true,
      title: `New booking ${booking.bookingCode} - ${details.vehicleName || 'vehicle'}`,
      body:
        `${details.customerName}${details.customerPhone ? ` (${details.customerPhone})` : ''} booked ` +
        `${details.vehicleName || 'a vehicle'}${details.registrationNumber ? ` ${details.registrationNumber}` : ''}` +
        `${span ? ` for ${span}` : ''}. ` +
        `${details.pickupAddress ? `Pickup ${details.pickupAddress}. ` : ''}` +
        `${money(booking)} by ${details.paymentMethod}.`,
    };
  },

  paymentSubmitted: (booking) => {
    const details = detailsOf(booking);

    return {
      type: AdminNotification.TYPE.PAYMENT_SUBMITTED,
      // The whole point of this notice: a payment is waiting on a human.
      actionRequired: true,
      title: `Payment to verify - ${booking.bookingCode}`,
      body:
        `${details.customerName} says they paid ${money(booking)} by GPay for ` +
        `${details.vehicleName || 'their booking'}. Reference ${details.transactionId || 'not given'}. ` +
        'Check it against the bank credit before marking it paid.',
    };
  },

  paymentVerified: (booking) => {
    const details = detailsOf(booking);

    return {
      type: AdminNotification.TYPE.PAYMENT_VERIFIED,
      actionRequired: false,
      title: `Payment confirmed - ${booking.bookingCode}`,
      body:
        `${money(booking)} for ${details.vehicleName || 'the booking'} is marked paid` +
        `${booking.payment?.verifiedByAdminName ? ` by ${booking.payment.verifiedByAdminName}` : ''}.`,
    };
  },

  bookingCancelled: (booking) => {
    const details = detailsOf(booking);
    const fee = booking.cancellation?.fee;

    return {
      type: AdminNotification.TYPE.BOOKING_CANCELLED,
      // A cancellation with a fee to collect, or a refund to make, needs action.
      actionRequired: Boolean(fee),
      title: `Booking ${booking.bookingCode} cancelled`,
      body:
        `${details.customerName} cancelled ${details.vehicleName || 'their booking'}` +
        `${booking.cancellation?.reason ? ` - ${booking.cancellation.reason}` : ''}. ` +
        `${fee ? `Cancellation fee ${details.currencySymbol}${fee}.` : 'No fee charged.'} ` +
        'The vehicle is back on the market.',
    };
  },

  driverAllocated: (booking) => {
    const details = detailsOf(booking);
    const driver = booking.driver || {};
    const span = period(booking);

    return {
      type: AdminNotification.TYPE.DRIVER_ALLOCATED,
      // News, not a queue item: the decision has already been made and acted on.
      actionRequired: false,
      title: `Driver allocated - ${booking.bookingCode}`,
      body:
        `${driver.name || 'A driver'}${driver.driverCode ? ` (${driver.driverCode})` : ''} ` +
        `is on ${details.vehicleName || 'the vehicle'}` +
        `${details.registrationNumber ? ` ${details.registrationNumber}` : ''}` +
        `${span ? ` for ${span}` : ''} - ${details.customerName}. ` +
        `${driver.smsSentAt ? 'The customer has been texted the details.' : 'The customer SMS did not send.'}`,
    };
  },

  driverReleased: (booking) => {
    const details = detailsOf(booking);

    return {
      type: AdminNotification.TYPE.DRIVER_ALLOCATED,
      // Somebody has to put another driver on it.
      actionRequired: true,
      title: `Driver removed - ${booking.bookingCode}`,
      body:
        `${details.vehicleName || 'The vehicle'}` +
        `${details.registrationNumber ? ` ${details.registrationNumber}` : ''} for ` +
        `${details.customerName} has no driver allocated. The booking is ${booking.bookingStatus}.`,
    };
  },

  statusChanged: (booking) => {
    const details = detailsOf(booking);

    return {
      type: AdminNotification.TYPE.BOOKING_STATUS,
      actionRequired: false,
      title: `Booking ${booking.bookingCode} is now ${booking.bookingStatus}`,
      body: `${details.vehicleName || 'Vehicle'}${
        details.registrationNumber ? ` ${details.registrationNumber}` : ''
      } for ${details.customerName}.`,
    };
  },
};

/** Writes one notice about a booking and pushes it to any open panel. */
async function recordBooking(templateName, booking) {
  try {
    const template = templates[templateName];
    if (!template) {
      logger.warn(`Unknown admin notification template "${templateName}"`);
      return null;
    }

    const { type, title, body, actionRequired } = template(booking);

    const record = await AdminNotification.create({
      type,
      title,
      body,
      actionRequired,
      bookingId: booking._id,
      bookingCode: booking.bookingCode,
      details: detailsOf(booking),
    });

    try {
      socket.emitAdminNotification(record);
    } catch (err) {
      logger.warn(`Admin notification socket emit failed: ${err.message}`);
    }

    return record;
  } catch (err) {
    logger.warn(`AdminNotification write failed for "${templateName}": ${err.message}`);
    return null;
  }
}

/** One page of notices, newest first, with each row's read flag for this admin. */
async function list({ adminId, page = 1, limit = 20, unreadOnly = false, actionRequiredOnly = false }) {
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safeLimit = Math.min(50, Math.max(1, Number.parseInt(limit, 10) || 20));

  const query = {};
  if (unreadOnly) query.readBy = { $ne: adminId };
  if (actionRequiredOnly) query.actionRequired = true;

  const [items, total, unread] = await Promise.all([
    AdminNotification.find(query)
      .sort({ createdAt: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit),
    AdminNotification.countDocuments(query),
    AdminNotification.countDocuments({ readBy: { $ne: adminId } }),
  ]);

  return {
    items: items.map((item) => item.toAdminJSON(adminId)),
    page: safePage,
    limit: safeLimit,
    total,
    unread,
  };
}

async function unreadCount(adminId) {
  const [unread, actionRequired] = await Promise.all([
    AdminNotification.countDocuments({ readBy: { $ne: adminId } }),
    AdminNotification.countDocuments({ readBy: { $ne: adminId }, actionRequired: true }),
  ]);

  return { unread, actionRequired };
}

/** `$addToSet`, so reading twice does not grow the array. */
async function markRead({ adminId, notificationId }) {
  const updated = await AdminNotification.findByIdAndUpdate(
    notificationId,
    { $addToSet: { readBy: adminId } },
    { new: true }
  );

  return updated ? updated.toAdminJSON(adminId) : null;
}

async function markAllRead(adminId) {
  const result = await AdminNotification.updateMany(
    { readBy: { $ne: adminId } },
    { $addToSet: { readBy: adminId } }
  );

  return result.modifiedCount || 0;
}

/**
 * Emails all active, email-verified PP Track admin users when a customer
 * confirms a booking through the Customer Web. Best-effort and never throws.
 */
async function notifyAdminsBookingConfirmedByEmail(booking) {
  try {
    const admins = await Admin.find({
      status: ADMIN_STATUS.ACTIVE,
      isEmailVerified: true,
    })
      .select('email')
      .lean();

    const recipients = Array.from(
      new Set(
        admins
          .map((admin) => String(admin.email || '').trim().toLowerCase())
          .filter(Boolean)
      )
    );

    if (!recipients.length) {
      logger.warn(
        `No active verified admin email recipients found for booking ${booking?.bookingCode || 'unknown'}.`
      );
      return [];
    }

    const { subject, text, html, attachments } = emailTemplate.bookingConfirmedAdminEmail(booking);

    const outcomes = await Promise.allSettled(
      recipients.map((to) => emailProvider.sendEmail({ to, subject, text, html, attachments }))
    );

    outcomes.forEach((outcome, index) => {
      if (outcome.status === 'rejected') {
        logger.warn(
          `Admin booking confirmation email failed for ${recipients[index]} ` +
            `(${booking?.bookingCode || 'unknown'}): ${outcome.reason?.message || outcome.reason}`
        );
      }
    });

    return outcomes.map((outcome, index) => ({
      email: recipients[index],
      sent: outcome.status === 'fulfilled',
      error: outcome.status === 'rejected' ? outcome.reason?.message || String(outcome.reason) : null,
    }));
  } catch (err) {
    logger.warn(
      `Admin booking confirmation email failed for ${booking?.bookingCode || 'unknown'}: ${err.message}`
    );
    return [];
  }
}

module.exports = {
  recordBooking,
  notifyAdminsBookingConfirmedByEmail,
  list,
  unreadCount,
  markRead,
  markAllRead,
  detailsOf,
  templates,
  TYPE: AdminNotification.TYPE,
};
