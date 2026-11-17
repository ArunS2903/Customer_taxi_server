'use strict';

const Customer = require('../models/Customer');
const Notification = require('../models/Notification');
const logger = require('../config/logger');
const { env } = require('../config/env');
const {
  BOOKING_STATUS,
  NOTIFICATION_TYPE,
  PAYMENT_METHOD,
  PAYMENT_STATUS,
} = require('../constants/domain');
const pushService = require('./push.service');
const smsProvider = require('./sms.provider');
const socket = require('./socket');

/**
 * Notification fan-out.
 *
 * Order is deliberate: persist, then emit over the socket, then attempt push.
 * The database row is the record of truth that the in-app history reads, so a
 * failed push never loses the message. Nothing here is allowed to throw into
 * the caller - a booking must not fail because a notification did.
 */

/**
 * Whether the customer wants this notification pushed. Transactional messages
 * about a booking honour the `push` switch; marketing honours `promotions` too.
 */
function wantsPush(customer, type) {
  const prefs = customer.notificationPrefs || {};
  if (prefs.push === false) return false;
  if (type === NOTIFICATION_TYPE.PROMOTION) return prefs.promotions !== false;
  return true;
}

async function notify({ customerId, type, title, body, data = {}, bookingId = null }) {
  let record;

  try {
    record = await Notification.create({ customerId, type, title, body, data, bookingId });
  } catch (err) {
    logger.error(`Could not persist notification for ${customerId}: ${err.message}`);
    return null;
  }

  try {
    socket.emitNotification(customerId, record);
  } catch (err) {
    logger.warn(`Socket notification emit failed: ${err.message}`);
  }

  if (!pushService.isEnabled()) {
    return record;
  }

  try {
    // `devices` is select:false, so ask for it explicitly.
    const customer = await Customer.findById(customerId).select('+devices notificationPrefs');
    if (!customer || !wantsPush(customer, type) || !customer.devices?.length) {
      return record;
    }

    const deadTokens = [];
    const results = await Promise.all(
      customer.devices.map((device) =>
        pushService.sendToToken({
          fcmToken: device.fcmToken,
          title,
          body,
          data: { ...data, type, bookingId: bookingId ? String(bookingId) : '' },
        })
      )
    );

    results.forEach((result, index) => {
      if (result.unregistered) deadTokens.push(customer.devices[index].fcmToken);
    });

    if (deadTokens.length) {
      await Customer.updateOne(
        { _id: customerId },
        { $pull: { devices: { fcmToken: { $in: deadTokens } } } }
      );
      logger.debug(`Pruned ${deadTokens.length} dead FCM token(s) for ${customerId}`);
    }

    const anySent = results.some((r) => r.ok);
    const firstError = results.find((r) => !r.ok && !r.unregistered)?.error || null;

    record.pushSentAt = anySent ? new Date() : null;
    record.pushError = anySent ? null : firstError;
    await record.save();
  } catch (err) {
    logger.warn(`Push delivery failed for ${customerId}: ${err.message}`);
  }

  return record;
}

// --- Call sites for each event in the booking lifecycle --------------------

function money(booking) {
  const symbol = booking.payment?.currencySymbol || booking.fareBreakdown?.currencySymbol || '';
  const amount = booking.payment?.amount ?? booking.displayFare;
  return `${symbol}${amount}`;
}

/** "12 Nov" - short, because these strings go into 160-character texts. */
function shortDate(value) {
  if (!value) return '';
  return new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

/** The hire period, or an empty string on a legacy trip booking. */
function period(booking) {
  if (!booking.hire?.startAt || !booking.hire?.endAt) return '';
  return `${shortDate(booking.hire.startAt)} to ${shortDate(booking.hire.endAt)}`;
}

/**
 * The first, most identifying part of an address.
 *
 * A full formatted address runs to three or four SMS segments on its own, so
 * the leading component - the one a customer would say out loud to a driver -
 * is what goes in a text.
 */
function shortAddress(address) {
  const value = String(address || '').trim();
  if (!value) return 'your pickup point';
  return value.split(',')[0].slice(0, 40);
}

/** The car, as a customer would recognise it. */
function vehicleLabel(booking) {
  const name = booking.vehicle?.name || booking.vehicleTypeName || 'your vehicle';
  const plate = booking.vehicle?.registrationNumber;
  return plate ? `${name} (${plate})` : name;
}

const templates = {
  registered: (customer) => ({
    type: NOTIFICATION_TYPE.ACCOUNT,
    title: 'Welcome aboard',
    body: `Your account is ready, ${customer.fullName.split(' ')[0]}. Book your first ride whenever you are.`,
  }),

  loggedIn: () => ({
    type: NOTIFICATION_TYPE.ACCOUNT,
    title: 'New sign-in',
    body: 'Your account was signed in on a new device. If this was not you, change your password.',
  }),

  passwordChanged: () => ({
    type: NOTIFICATION_TYPE.ACCOUNT,
    title: 'Password changed',
    body: 'Your password was changed and you have been signed out of other devices.',
  }),

  bookingCreated: (booking) => ({
    type: NOTIFICATION_TYPE.BOOKING_CREATED,
    title: `Booking ${booking.bookingCode} confirmed`,
    body: booking.hire
      ? `${vehicleLabel(booking)} ${period(booking)}. Total ${money(booking)}.`
      : `${booking.vehicleTypeName} to ${booking.destination.address}. Estimated fare ${money(booking)}.`,
  }),

  paymentSubmitted: (booking) => ({
    type: NOTIFICATION_TYPE.PAYMENT,
    title: 'Payment reference received',
    body:
      `Thanks. We are checking reference ${booking.payment?.transactionId || ''} against our account ` +
      `and will confirm booking ${booking.bookingCode} shortly.`,
  }),

  paymentRejected: (booking) => ({
    type: NOTIFICATION_TYPE.PAYMENT,
    title: 'We could not find that payment',
    body:
      `${booking.payment?.rejectionReason || 'The reference did not match a payment we received.'} ` +
      `Please check your GPay receipt and submit the reference again for ${booking.bookingCode}.`,
  }),

  statusChanged: (booking) => ({
    type: NOTIFICATION_TYPE.BOOKING_STATUS,
    title: `Booking ${booking.bookingCode} is now ${booking.bookingStatus}`,
    body: `${booking.vehicleTypeName} from ${booking.pickup.address}.`,
  }),

  /**
   * A driver has been put on the booking.
   *
   * The number is in the body on purpose: this notification is what a customer
   * opens when the driver has not turned up, and sending them back to the
   * booking screen to find a phone number is one tap too many at exactly the
   * wrong moment.
   */
  driverAssigned: (booking) => ({
    type: NOTIFICATION_TYPE.DRIVER_ASSIGNED,
    title: 'Driver allocated to your booking',
    body: booking.driver?.name
      ? `${booking.driver.name}${booking.driver.phone ? `, ${booking.driver.phone}` : ''} will drive ` +
        `${vehicleLabel(booking)}${booking.hire ? ` ${period(booking)}` : ''}.`
      : `A driver has been allocated to booking ${booking.bookingCode}.`,
  }),

  driverArrived: (booking) => ({
    type: NOTIFICATION_TYPE.DRIVER_ARRIVED,
    title: 'Your driver has arrived',
    body: `Your ${booking.vehicleTypeName} is waiting at ${booking.pickup.address}.`,
  }),

  tripCompleted: (booking) => ({
    type: NOTIFICATION_TYPE.TRIP_COMPLETED,
    title: 'Trip completed',
    body: `Thanks for riding with us. Total fare ${money(booking)}.`,
  }),

  bookingCancelled: (booking) => ({
    type: NOTIFICATION_TYPE.BOOKING_CANCELLED,
    title: `Booking ${booking.bookingCode} cancelled`,
    body: booking.cancellation?.fee
      ? `A cancellation fee of ${booking.fareBreakdown?.currencySymbol || ''}${booking.cancellation.fee} applies.`
      : 'Your booking was cancelled. No cancellation fee was charged.',
  }),

  paymentConfirmed: (booking) => ({
    type: NOTIFICATION_TYPE.PAYMENT,
    title: 'Payment received',
    body: `We received ${money(booking)} for booking ${booking.bookingCode}.`,
  }),
};

/**
 * The events worth a text message, and the exact wording.
 *
 * Only a few: an SMS costs money on every send and lands whether the customer
 * wants it or not, so it is reserved for the things they would be upset to miss
 * - their booking landing, their money being accounted for, and a cancellation.
 * Status churn stays in the app.
 *
 * Each message is written to survive a single 160-character segment where it
 * can, and leads with the booking code because that is what a customer quotes
 * back on the phone.
 */
const smsTemplates = {
  bookingCreated: (booking) => {
    const pay =
      booking.paymentMethod === PAYMENT_METHOD.CASH
        ? 'Pay on arrival.'
        : booking.paymentStatus === 'Paid'
          ? 'Paid.'
          : 'Complete payment in the app.';

    return (
      `Booking ${booking.bookingCode} confirmed. ${vehicleLabel(booking)} ` +
      `${period(booking)}. Total ${money(booking)}. ${pay}`
    );
  },

  /**
   * The driver's details, texted the moment an admin allocates them.
   *
   * This one earns a text more clearly than anything else here: it is the
   * message the customer needs when they are standing outside waiting, which is
   * exactly when they may have no data connection to open the app with. Name
   * first, then the number, then the car - the order somebody reads aloud.
   */
  driverAssigned: (booking) => {
    const driver = booking.driver || {};
    const plate = driver.vehicleNumber ? ` ${driver.vehicleNumber}` : '';

    return (
      `Booking ${booking.bookingCode}: driver allocated. ` +
      `${driver.name || 'Your driver'}${driver.phone ? `, ${driver.phone}` : ''}. ` +
      `Vehicle ${driver.vehicleModel || booking.vehicleTypeName}${plate}` +
      `${booking.hire ? `, ${period(booking)}` : ''}.`
    );
  },

  /**
   * Every status an administrator sets, texted to the customer.
   *
   * One template per status rather than a single "your booking is now X",
   * because the useful half of each message is different: Confirmed needs the
   * dates, Driver Arrived needs the pickup, Completed needs what is owed. A
   * generic sentence would be cheaper to write and worth less to read.
   *
   * The fallback at the end matters as much as the cases above it: a status
   * added to BOOKING_STATUS later must still produce a sensible text rather
   * than silently sending nothing, which is what a missing template would do.
   */
  statusChanged: (booking) => {
    const code = booking.bookingCode;
    const brand = env.brand.appName;

    switch (booking.bookingStatus) {
      case BOOKING_STATUS.CONFIRMED:
        return (
          `${brand}: booking ${code} is CONFIRMED. ${vehicleLabel(booking)}` +
          `${booking.hire ? ` ${period(booking)}` : ''}. Total ${money(booking)}.`
        );

      case BOOKING_STATUS.DRIVER_ASSIGNED:
        return booking.driver?.name
          ? `${brand}: booking ${code} - driver allocated. ${booking.driver.name}` +
              `${booking.driver.phone ? `, ${booking.driver.phone}` : ''}.`
          : `${brand}: booking ${code} is now DRIVER ASSIGNED.`;

      case BOOKING_STATUS.DRIVER_ARRIVED:
        return (
          `${brand}: your driver has arrived for booking ${code} at ` +
          `${shortAddress(booking.pickup?.address)}.`
        );

      case BOOKING_STATUS.IN_PROGRESS:
        return `${brand}: booking ${code} has started. Have a safe journey.`;

      case BOOKING_STATUS.COMPLETED:
        return (
          `${brand}: booking ${code} is COMPLETED. ` +
          (booking.paymentStatus === PAYMENT_STATUS.PAID
            ? `Payment of ${money(booking)} received. Thank you for travelling with us.`
            : `Amount due ${money(booking)}. Pay online or by cash in the app.`)
        );

      case BOOKING_STATUS.CANCELLED:
        return smsTemplates.bookingCancelled(booking);

      case BOOKING_STATUS.PENDING:
        return `${brand}: booking ${code} is back to PENDING while we confirm it.`;

      default:
        return `${brand}: booking ${code} is now ${booking.bookingStatus}.`;
    }
  },

  paymentConfirmed: (booking) =>
    `Payment of ${money(booking)} received for booking ${booking.bookingCode}. Thank you.`,

  bookingCancelled: (booking) =>
    booking.cancellation?.fee
      ? `Booking ${booking.bookingCode} cancelled. A cancellation fee of ` +
        `${booking.fareBreakdown?.currencySymbol || ''}${booking.cancellation.fee} applies.`
      : `Booking ${booking.bookingCode} cancelled. No cancellation fee was charged.`,
};

/**
 * Sends the text for an event, if that event has one, and records the outcome
 * on the notification row.
 *
 * Never throws. A failed SMS is a logged fact on the row, not an error that
 * reaches the booking - the customer still has the in-app notification, which
 * is the record of truth.
 */
async function deliverSms({ record, booking, templateName }) {
  const template = smsTemplates[templateName];
  if (!template) return null;

  const to = booking.customerPhone;
  if (!to) {
    // An email-only customer. Not a failure, just nothing to text.
    return null;
  }

  const message = template(booking);

  try {
    const result = await smsProvider.sendSms({ to, message });

    if (record) {
      record.smsTo = to;
      record.smsSentAt = new Date();
      record.smsError = null;
      await record.save();
    }

    logger.info(
      `Booking SMS for ${booking.bookingCode} sent to ${to}` +
        `${result?.mocked ? ' (mock provider - logged, not texted)' : ''}`
    );

    return result;
  } catch (err) {
    logger.warn(`Booking SMS for ${booking.bookingCode} failed: ${err.message}`);

    if (record) {
      record.smsTo = to;
      record.smsSentAt = null;
      record.smsError = String(err.message).slice(0, 300);
      await record.save().catch(() => {});
    }

    return null;
  }
}

/**
 * Notifies about a booking using one of the templates above: an in-app record,
 * a socket push, an FCM push, and a text message where the event warrants one.
 */
async function notifyBooking(templateName, booking) {
  const template = templates[templateName];
  if (!template) {
    logger.warn(`Unknown notification template "${templateName}"`);
    return null;
  }

  const { type, title, body } = template(booking);
  const record = await notify({
    customerId: booking.customerId,
    type,
    title,
    body,
    bookingId: booking._id,
    data: { bookingCode: booking.bookingCode, bookingStatus: booking.bookingStatus },
  });

  await deliverSms({ record, booking, templateName });

  return record;
}

/** Notifies about an account event (registration, sign-in, password change). */
async function notifyAccount(templateName, customer) {
  const template = templates[templateName];
  if (!template) return null;

  const { type, title, body } = template(customer);
  return notify({ customerId: customer._id, type, title, body });
}

module.exports = {
  notify,
  notifyBooking,
  notifyAccount,
  templates,
  smsTemplates,
  deliverSms,
};
