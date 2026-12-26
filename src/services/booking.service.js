'use strict';

const mongoose = require('mongoose');
const Booking = require('../models/Booking');
const Counter = require('../models/Counter');
const BusinessContact = require('../models/BusinessContact');
const ApiError = require('../utils/ApiError');
const logger = require('../config/logger');
const { env } = require('../config/env');
const fareService = require('./fare.service');
const notificationService = require('./notification.service');
const adminNotificationService = require('./adminNotification.service');
const hireService = require('./hire.service');
const paymentService = require('./payment.service');
const geoService = require('./geo.service');
const socket = require('./socket');
const {
  BOOKING_STATUS,
  BOOKING_TYPE,
  BOOKING_STATUS_TRANSITIONS,
  TERMINAL_STATUSES,
  CANCELLABLE_STATUSES,
  ACTIVE_STATUSES,
  UPCOMING_STATUSES,
  PAYMENT_METHOD,
  PAYMENT_STATUS,
  NO_FEE_REASONS,
} = require('../constants/domain');

const BOOKING_CODE_KEY = 'bookingCode';
const BOOKING_CODE_PREFIX = 'TX-';

async function nextBookingCode() {
  const seq = await Counter.next(BOOKING_CODE_KEY);
  return `${BOOKING_CODE_PREFIX}${String(seq).padStart(6, '0')}`;
}

/** The single active business-contact document, or null if admin has not set one. */
async function activeBusinessContact() {
  return BusinessContact.findOne({ isActive: true }).sort({ updatedAt: -1 });
}

/**
 * Measures the route for display only.
 *
 * A hire is priced by the day, so this number buys nothing financially - it
 * exists because the booking detail screen draws a map and says how far the
 * trip is. That makes it entirely optional: if the Routes API is unconfigured
 * or fails, the booking proceeds with zeroes rather than failing over something
 * cosmetic. The per-kilometre fare path is not involved.
 */
async function measureForDisplay(pickup, destination) {
  try {
    const route = await geoService.measureRoute(pickup, destination);
    return {
      distanceKm: route.distanceKm || 0,
      durationMinutes: route.durationMinutes || 0,
      routePolyline: route.polyline || null,
      distanceSource: route.source || 'haversine',
    };
  } catch (err) {
    logger.warn(`Route measurement skipped for a hire booking: ${err.message}`);
    return {
      distanceKm: 0,
      durationMinutes: 0,
      routePolyline: null,
      distanceSource: 'unmeasured',
    };
  }
}

/**
 * Creates a vehicle hire.
 *
 * Everything that determines money or identity is derived server-side:
 *   - the customer comes from the access token, never from the body
 *   - the daily rate and the deposit are read from the vehicle, not the request
 *   - the day count comes from the period, so the client cannot send a total
 *   - status and payment status always start at Pending
 *
 * The order of the two writes is the important part. The vehicle's days are
 * claimed *before* the booking is written, so the unique index on
 * `(vehicleId, day)` arbitrates between two customers submitting at the same
 * instant. That is why the booking's `_id` is minted up front: the hold rows
 * have to name a booking that does not exist yet. If the booking then fails to
 * save, the holds are released - a hold without a booking would cost
 * availability, while a booking without a hold could let the same car twice.
 *
 * Repeat submissions are absorbed by `idempotencyKey`, before any of that, so a
 * double tap never reaches the lock.
 */
async function createHireBooking({ customer, payload, requestIp }) {
  const {
    vehicleId,
    startAt,
    endAt,
    pickup,
    destination,
    paymentMethod,
    specialInstructions,
    source,
    idempotencyKey,
  } = payload;
  const bookingSource = source || 'customer_app';

  // Fast path: a key we have already seen. Saves repricing and a Routes call.
  if (idempotencyKey) {
    const existing = await Booking.findOne({ idempotencyKey, customerId: customer._id });
    if (existing) {
      return { booking: existing, deduplicated: true };
    }
  }

  if (paymentMethod === PAYMENT_METHOD.GPAY && !paymentService.isGpayEnabled()) {
    throw ApiError.badRequest(
      'Online payment is not available. Please choose Cash on Travel.',
      'GPAY_NOT_CONFIGURED',
      { field: 'paymentMethod' }
    );
  }

  // Prices the hire and tells us whether the car is free for it. Throws for a
  // vehicle that cannot be hired at all, or a period that makes no sense.
  const quote = await hireService.quote({ vehicleId, startAt, endAt });

  if (!quote.isAvailable) {
    throw ApiError.conflict(
      `${quote.vehicle.name} is already booked on ${quote.conflictingDays.join(', ')}. Please choose different dates or another vehicle.`,
      'VEHICLE_ALREADY_BOOKED',
      { conflictingDays: quote.conflictingDays }
    );
  }

  const [contact, route] = await Promise.all([
    activeBusinessContact(),
    measureForDisplay(pickup, destination),
  ]);

  if (!contact) {
    logger.warn('No active BusinessContact document - booking will carry no contact snapshot.');
  }

  const category = hireService.categoryLabel(quote.vehicle);
  const fareBreakdown = hireService.hireFareBreakdown({
    hire: quote.hire,
    currency: quote.currency,
    currencySymbol: quote.currencySymbol,
  });

  const bookingId = new mongoose.Types.ObjectId();
  const bookingCode = await nextBookingCode();
  const now = new Date();

  // --- The lock. Nothing below may run if this fails. ----------------------
  await hireService.claimPeriod({
    vehicleId: quote.vehicle._id,
    startAt: quote.hire.startAt,
    endAt: quote.hire.endAt,
    bookingId,
    bookingCode,
    customerId: customer._id,
  });

  const doc = {
    _id: bookingId,
    bookingCode,
    bookingType: BOOKING_TYPE.HIRE,

    customerId: customer._id,
    customerName: customer.fullName,
    customerPhone: customer.phone || null,
    customerEmail: customer.email || null,

    vehicleId: quote.vehicle._id,
    vehicle: hireService.vehicleSnapshot(quote.vehicle),

    hire: quote.hire,

    vehicleTypeId: category.id || null,
    vehicleTypeName: category.name,
    vehicleTypeCode: category.code || undefined,

    pickup: {
      address: pickup.address,
      latitude: Number(pickup.latitude),
      longitude: Number(pickup.longitude),
      placeId: pickup.placeId || undefined,
    },
    destination: {
      address: destination.address,
      latitude: Number(destination.latitude),
      longitude: Number(destination.longitude),
      placeId: destination.placeId || undefined,
    },

    ...route,

    estimatedFare: fareBreakdown.total,
    finalFare: null,
    fareBreakdown,

    bookingStatus: BOOKING_STATUS.PENDING,
    statusHistory: [
      {
        status: BOOKING_STATUS.PENDING,
        at: now,
        byRole: 'customer',
        byId: customer._id.toString(),
        note: 'Booking created from the customer app.',
      },
    ],

    paymentMethod,
    paymentStatus: PAYMENT_STATUS.UNPAID,
    payment: paymentService.initialPayment({
      amount: fareBreakdown.total,
      currency: quote.currency,
      currencySymbol: quote.currencySymbol,
      method: paymentMethod,
      bookingCode,
    }),

    // A hire has a period of its own, so the trip-era "scheduled pickup" field
    // is simply the start of it - kept populated because the app and the admin
    // queue both sort and filter on it.
    scheduledAt: quote.hire.startAt,
    specialInstructions: specialInstructions || undefined,

    businessContactSnapshot: contact ? contact.toSnapshot() : null,
    idempotencyKey: idempotencyKey || undefined,
    source: bookingSource,
  };

  let booking;
  try {
    booking = await Booking.create(doc);
  } catch (err) {
    /**
     * 11000 is a duplicate key. On `idempotencyKey` it means a concurrent
     * request for the same tap won the race *after* our fast-path check. Its
     * booking already holds the days, so release ours and return theirs.
     */
    if (err.code === 11000 && idempotencyKey && err.keyPattern?.idempotencyKey) {
      await hireService.releasePeriod(bookingId);
      const existing = await Booking.findOne({ idempotencyKey, customerId: customer._id });
      if (existing) {
        return { booking: existing, deduplicated: true };
      }
      throw err;
    }

    // A duplicate bookingCode means two requests drew the same counter value,
    // which should be impossible; retry once with a fresh code rather than
    // failing the customer's booking.
    if (err.code === 11000 && err.keyPattern?.bookingCode) {
      doc.bookingCode = await nextBookingCode();
      booking = await Booking.create(doc);
    } else {
      // The days are claimed for a booking that does not exist. Give them back.
      await hireService.releasePeriod(bookingId);
      throw err;
    }
  }

  /**
   * The car is now committed, so the fleet must say so. Recomputed from live
   * bookings rather than blindly set, so the one case that must not be
   * overwritten - a vehicle an admin put under maintenance - is respected.
   */
  await hireService.syncVehicleAvailability(quote.vehicle._id).catch((err) => {
    logger.warn(`Could not sync availability for ${quote.vehicle.registrationNumber}: ${err.message}`);
  });

  logger.info(
    `Hire ${booking.bookingCode} created by ${customer._id}: ${booking.vehicle.registrationNumber} ` +
      `for ${booking.hire.days} day(s), ${quote.currency} ${booking.estimatedFare} by ${paymentMethod} ` +
      `(ip ${requestIp || 'unknown'})`
  );

  // Everything below is best-effort and must not fail the booking.
  try {
    socket.emitBookingUpdate(booking, 'booking:created');
  } catch (err) {
    logger.warn(`Socket emit failed for ${booking.bookingCode}: ${err.message}`);
  }

  // Customer: in-app record, push, and the confirmation SMS the brief requires.
  notificationService.notifyBooking('bookingCreated', booking).catch(() => {});
  // Admin: the panel's notification feed, carrying the booking details.
  void adminNotificationService.recordBooking('bookingCreated', booking);
  // Admin email: notify active verified admins for Customer Web confirmations.
  if (bookingSource === 'customer_web') {
    void adminNotificationService.notifyAdminsBookingConfirmedByEmail(booking);
  }

  return { booking, deduplicated: false };
}

/**
 * Works out the cancellation fee for a booking being cancelled now.
 *
 * Free when: inside the grace window, the driver had not been assigned, or the
 * reason puts the fault on our side. Otherwise the fee from the FareRule
 * applies, falling back to BOOKING_LATE_CANCEL_FEE if the rule sets none.
 */
async function computeCancellationFee(booking, reason) {
  if (NO_FEE_REASONS.includes(reason)) {
    return { fee: 0, waived: true };
  }

  /**
   * A hire has no dispatch clock to run a grace window against, so the test is
   * simply whether the car has gone out yet. Cancel before the hire starts and
   * it costs nothing - the days go straight back on the market and we have lost
   * nothing. Cancel after, and the late fee applies, because the car was
   * standing reserved for a customer who did not come.
   *
   * No FareRule is consulted: those price a category's trips per kilometre and
   * have nothing to say about a vehicle hire.
   */
  if (booking.isHire) {
    if (booking.bookingStatus === BOOKING_STATUS.PENDING) {
      return { fee: 0, waived: true };
    }

    const startsAt = booking.hire?.startAt ? new Date(booking.hire.startAt).getTime() : null;
    if (startsAt === null || Date.now() < startsAt) {
      return { fee: 0, waived: true };
    }

    const fee = Math.max(0, env.booking.lateCancelFee);
    return { fee, waived: fee === 0 };
  }

  // Nobody has been dispatched yet, so cancelling costs us nothing.
  if (
    booking.bookingStatus === BOOKING_STATUS.PENDING ||
    booking.bookingStatus === BOOKING_STATUS.CONFIRMED
  ) {
    return { fee: 0, waived: true };
  }

  let graceSeconds = env.booking.freeCancelWindowSeconds;
  let ruleFee = null;

  try {
    const rule = await fareService.resolveFareRule(booking.vehicleTypeId, booking.createdAt);
    if (rule.freeCancellationMinutes != null) graceSeconds = rule.freeCancellationMinutes * 60;
    if (rule.cancellationFee != null) ruleFee = rule.cancellationFee;
  } catch (err) {
    logger.warn(`No fare rule for cancellation fee on ${booking.bookingCode}: ${err.message}`);
  }

  // The grace window runs from the moment a driver was assigned, not from the
  // booking, so a customer is not penalised for a long dispatch wait.
  const clockStart = booking.driver?.assignedAt || booking.createdAt;
  const elapsedSeconds = (Date.now() - new Date(clockStart).getTime()) / 1000;

  if (elapsedSeconds <= graceSeconds) {
    return { fee: 0, waived: true };
  }

  const fee = ruleFee != null ? ruleFee : env.booking.lateCancelFee;
  return { fee: Math.max(0, fee), waived: fee === 0 };
}

/**
 * Cancels a booking on the customer's behalf.
 *
 * The status transition is a single atomic `findOneAndUpdate` conditioned on the
 * booking still being in a cancellable state. That is what prevents the race
 * the brief calls out: if the admin assigns a driver or completes the trip
 * between our read and our write, the filter no longer matches, nothing is
 * written, and we report the real current status instead of silently cancelling
 * a trip that had already moved on.
 */
async function cancelBooking({ booking, customer, reason, remarks }) {
  if (booking.bookingStatus === BOOKING_STATUS.CANCELLED) {
    throw ApiError.conflict('This booking is already cancelled.', 'BOOKING_ALREADY_CANCELLED');
  }
  if (booking.bookingStatus === BOOKING_STATUS.COMPLETED) {
    throw ApiError.conflict(
      'This trip is already completed and cannot be cancelled.',
      'BOOKING_ALREADY_COMPLETED'
    );
  }
  if (!CANCELLABLE_STATUSES.includes(booking.bookingStatus)) {
    throw ApiError.conflict(
      `A booking that is ${booking.bookingStatus} can no longer be cancelled. Please contact support.`,
      'BOOKING_NOT_CANCELLABLE',
      { bookingStatus: booking.bookingStatus }
    );
  }

  const { fee, waived } = await computeCancellationFee(booking, reason);
  const now = new Date();

  const cancellation = {
    reason: reason || 'Other',
    remarks: remarks || undefined,
    cancelledByRole: 'customer',
    cancelledById: customer._id.toString(),
    cancelledAt: now,
    fee,
    feeWaived: waived,
  };

  const updated = await Booking.findOneAndUpdate(
    {
      _id: booking._id,
      customerId: customer._id,
      // The compare-and-set guard. Also re-checks ownership.
      bookingStatus: { $in: CANCELLABLE_STATUSES },
    },
    {
      $set: {
        bookingStatus: BOOKING_STATUS.CANCELLED,
        cancellation,
        /**
         * Refunded means money went back, so it is only correct when money
         * came in: a booking cancelled before it was ever paid has nothing to
         * refund, and saying otherwise tells the customer they are owed a
         * transfer that will never arrive.
         *
         * Everything else stays Pending. With the booking terminal that reads
         * as "no payment was taken", and it keeps a cancellation fee visible as
         * still owed - which is the one case where something really is.
         */
        paymentStatus:
          booking.paymentStatus === PAYMENT_STATUS.PAID
            ? PAYMENT_STATUS.REFUNDED
            : PAYMENT_STATUS.PENDING,
      },
      $push: {
        statusHistory: {
          status: BOOKING_STATUS.CANCELLED,
          at: now,
          byRole: 'customer',
          byId: customer._id.toString(),
          note: reason ? `Cancelled by customer: ${reason}` : 'Cancelled by customer',
        },
      },
    },
    { new: true }
  );

  if (!updated) {
    // Someone moved the booking under us. Report where it actually is.
    const current = await Booking.findById(booking._id).select('bookingStatus');
    throw ApiError.conflict(
      current
        ? `This booking moved to "${current.bookingStatus}" while you were cancelling. Pull to refresh and try again.`
        : 'This booking no longer exists.',
      'BOOKING_STATE_CHANGED',
      { bookingStatus: current?.bookingStatus || null }
    );
  }

  logger.info(`Booking ${updated.bookingCode} cancelled by customer (fee ${fee})`);

  /**
   * Put the car back on the market.
   *
   * This runs after the status write rather than before, and is awaited rather
   * than fired off: releasing the days while the cancellation could still fail
   * its compare-and-set would free a car that is in fact still booked, which is
   * the one direction of this that sells the same vehicle twice.
   */
  if (updated.vehicleId) {
    try {
      await hireService.releasePeriod(updated._id);
      await hireService.syncVehicleAvailability(updated.vehicleId);
    } catch (err) {
      logger.error(
        `Booking ${updated.bookingCode} was cancelled but its vehicle hold could not be released: ${err.message}`
      );
    }
  }

  try {
    socket.emitBookingUpdate(updated, 'booking:cancelled');
  } catch (err) {
    logger.warn(`Socket emit failed for ${updated.bookingCode}: ${err.message}`);
  }
  notificationService.notifyBooking('bookingCancelled', updated).catch(() => {});
  void adminNotificationService.recordBooking('bookingCancelled', updated);

  return updated;
}

/**
 * Moves a booking to a new status on the admin's behalf.
 *
 * Three things have to happen together and in this order:
 *
 *   1. the move is checked against BOOKING_STATUS_TRANSITIONS, so the panel
 *      cannot jump a booking from Pending straight to Completed
 *   2. the write is a compare-and-set on the status we believed it was in, so
 *      two admins clicking at once cannot both apply a transition
 *   3. only then, if the booking has finished, the vehicle is released
 *
 * Releasing last matters for the same reason as in `cancelBooking`: freeing a
 * car whose status write then failed would put a still-booked vehicle back on
 * the market.
 */
async function changeStatus({ booking, admin, status, note }) {
  const current = booking.bookingStatus;

  if (current === status) {
    throw ApiError.conflict(
      `This booking is already ${status}.`,
      'BOOKING_STATUS_UNCHANGED',
      { bookingStatus: current }
    );
  }

  const allowed = BOOKING_STATUS_TRANSITIONS[current] || [];

  if (!allowed.includes(status)) {
    throw ApiError.conflict(
      allowed.length
        ? `A booking that is "${current}" can only move to: ${allowed.join(', ')}.`
        : `A booking that is "${current}" is finished and cannot change status.`,
      'BOOKING_TRANSITION_NOT_ALLOWED',
      { from: current, to: status, allowed }
    );
  }

  const now = new Date();
  const isCancelling = status === BOOKING_STATUS.CANCELLED;

  const update = {
    $set: { bookingStatus: status },
    $push: {
      statusHistory: {
        status,
        at: now,
        byRole: 'admin',
        byId: admin._id.toString(),
        note: note || `Set to ${status} by ${admin.username}.`,
      },
    },
  };

  if (status === BOOKING_STATUS.COMPLETED) {
    update.$set.completedAt = now;
    /**
     * The hire ran its course, so the agreed total is the final one. Set here
     * rather than left null so the revenue figures - which only count completed
     * bookings and prefer `finalFare` - have a number to add up.
     */
    if (booking.isHire && booking.finalFare == null) {
      update.$set.finalFare = booking.estimatedFare;
    }
  }

  if (isCancelling) {
    update.$set.cancellation = {
      reason: note || 'Cancelled by the operator',
      cancelledByRole: 'admin',
      cancelledById: admin._id.toString(),
      cancelledAt: now,
      fee: 0,
      feeWaived: true,
    };
  }

  const updated = await Booking.findOneAndUpdate(
    // The compare-and-set: still where we last saw it.
    { _id: booking._id, bookingStatus: current },
    update,
    { new: true }
  );

  if (!updated) {
    const fresh = await Booking.findById(booking._id).select('bookingStatus');
    throw ApiError.conflict(
      fresh
        ? `This booking moved to "${fresh.bookingStatus}" while you were working on it. Refresh and try again.`
        : 'This booking no longer exists.',
      'BOOKING_STATE_CHANGED',
      { bookingStatus: fresh?.bookingStatus || null }
    );
  }

  if (updated.vehicleId && TERMINAL_STATUSES.includes(status)) {
    try {
      await hireService.releasePeriod(updated._id);
      await hireService.syncVehicleAvailability(updated.vehicleId);
    } catch (err) {
      logger.error(
        `Booking ${updated.bookingCode} is ${status} but its vehicle hold could not be released: ${err.message}`
      );
    }
  }

  logger.info(
    `Booking ${updated.bookingCode}: ${current} -> ${status} by admin ${admin.username}`
  );

  try {
    socket.emitBookingUpdate(updated, isCancelling ? 'booking:cancelled' : 'booking:updated');
  } catch (err) {
    logger.warn(`Socket emit failed for ${updated.bookingCode}: ${err.message}`);
  }

  notificationService
    .notifyBooking(isCancelling ? 'bookingCancelled' : 'statusChanged', updated)
    .catch(() => {});

  return updated;
}

/** Maps a My Bookings tab onto the statuses it shows. */
function statusFilterForTab(tab) {
  switch ((tab || '').toLowerCase()) {
    case 'upcoming':
      return { $in: UPCOMING_STATUSES };
    case 'active':
      return { $in: ACTIVE_STATUSES };
    case 'completed':
      return BOOKING_STATUS.COMPLETED;
    case 'cancelled':
      return BOOKING_STATUS.CANCELLED;
    default:
      return null;
  }
}

/** One page of a customer's bookings, newest first. */
async function listBookings({ customerId, tab, status, page = 1, limit = 10 }) {
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safeLimit = Math.min(50, Math.max(1, Number.parseInt(limit, 10) || 10));

  const query = { customerId };

  const tabFilter = statusFilterForTab(tab);
  if (tabFilter) {
    query.bookingStatus = tabFilter;
  } else if (status) {
    query.bookingStatus = status;
  }

  const [items, total] = await Promise.all([
    Booking.find(query)
      .sort({ createdAt: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit),
    Booking.countDocuments(query),
  ]);

  return {
    items: items.map((b) => b.toListJSON()),
    page: safePage,
    limit: safeLimit,
    total,
  };
}

/** Loads a booking the customer owns, or throws 404. */
async function getOwnedBooking(bookingId, customerId) {
  if (!mongoose.isValidObjectId(bookingId)) {
    throw ApiError.notFound('Booking not found.', 'BOOKING_NOT_FOUND');
  }

  const booking = await Booking.findOne({ _id: bookingId, customerId });

  if (!booking) {
    // Deliberately the same error whether the booking is missing or belongs to
    // someone else, so the endpoint cannot be used to probe for valid ids.
    throw ApiError.notFound('Booking not found.', 'BOOKING_NOT_FOUND');
  }

  return booking;
}

module.exports = {
  createHireBooking,
  cancelBooking,
  changeStatus,
  computeCancellationFee,
  listBookings,
  getOwnedBooking,
  activeBusinessContact,
  nextBookingCode,
  statusFilterForTab,
};
