'use strict';

const asyncHandler = require('../utils/asyncHandler');
const logger = require('../config/logger');
const Vehicle = require('../models/Vehicle');
const { toPublicUrl } = require('../utils/media');
const ApiError = require('../utils/ApiError');
const { ok, created } = require('../utils/ApiResponse');
const {
  CANCELLATION_REASONS,
  CANCELLABLE_STATUSES,
  PAYMENT_METHOD,
  PAYMENT_STATUS,
} = require('../constants/domain');
const { ACTIVITY_ACTION } = require('../constants/admin');
const bookingService = require('../services/booking.service');
const hireService = require('../services/hire.service');
const paymentService = require('../services/payment.service');
const notificationService = require('../services/notification.service');
const adminNotificationService = require('../services/adminNotification.service');
const activityLog = require('../services/activityLog.service');
const socket = require('../services/socket');

// --- POST /bookings/quote ---------------------------------------------------

/**
 * What a vehicle would cost for a period, and whether it is free for it.
 *
 * Exists so the confirmation screen can show the real total before the customer
 * commits, without creating anything. It is the same code path that prices the
 * booking itself, so the figure shown and the figure charged cannot diverge.
 *
 * An unavailable vehicle is a 200 with `isAvailable: false` and the clashing
 * dates, not an error: "that car is taken on the 13th" is the answer the date
 * picker asked for.
 */
const quoteHire = asyncHandler(async (req, res) => {
  const quote = await hireService.quote(req.body);

  return ok(
    res,
    {
      vehicle: quote.vehicle.toPublicJSON(),
      hire: {
        startAt: quote.hire.startAt,
        endAt: quote.hire.endAt,
        days: quote.hire.days,
        dailyRate: quote.hire.dailyRate,
        hireCharge: quote.hire.hireCharge,
        securityDeposit: quote.hire.securityDeposit,
        amountDue: quote.amountDue,
        currency: quote.currency,
        currencySymbol: quote.currencySymbol,
      },
      isAvailable: quote.isAvailable,
      conflictingDays: quote.conflictingDays,
      paymentMethods: paymentService.offeredMethods(),
    },
    quote.isAvailable
      ? 'OK'
      : `${quote.vehicle.name} is not free for all of those dates.`
  );
});

// --- POST /bookings ---------------------------------------------------------

/**
 * Creates a vehicle hire for the authenticated customer.
 *
 * The customer comes from the token, not the body - the client cannot book on
 * someone else's behalf. The daily rate, the day count, the total, the booking
 * code, the status and the payment status are all produced by the server.
 *
 * A repeat submission carrying the same `idempotencyKey` returns the original
 * booking with HTTP 200 instead of creating a second one; the first creation
 * returns 201. That difference lets the client tell a retry from a new booking
 * without having to compare bodies.
 */
const createBooking = asyncHandler(async (req, res) => {
  const { booking, deduplicated } = await bookingService.createHireBooking({
    customer: req.customer,
    payload: req.body,
    requestIp: req.ip,
  });

  const body = {
    booking: booking.toPublicJSON(),
    bookingReference: booking.bookingCode,
    deduplicated,
  };

  if (deduplicated) {
    // Not logged: the customer made one booking, and a retry of the same
    // request is the network repeating itself, not a second action.
    return ok(res, body, 'This booking was already created.');
  }

  void activityLog.record({
    action: ACTIVITY_ACTION.BOOKING_CREATED,
    customer: req.customer,
    req,
    metadata: {
      bookingCode: booking.bookingCode,
      vehicle: booking.vehicle?.name || null,
      paymentMethod: booking.paymentMethod,
      fare: booking.estimatedFare ?? null,
    },
  });

  return created(res, body, `Booking ${booking.bookingCode} confirmed.`);
});

// --- POST /bookings/:bookingId/payment/intent (legacy) ----------------------

/**
 * The old UPI deep links for a previously created booking, rebuilt on demand.
 *
 * Separate from creation because a customer may close the app mid-payment and
 * come back to it, and because the links carry nothing stateful - they are
 * derived from the booking and the configured payee, so handing them out again
 * is safe and changes nothing.
 */
const getPaymentIntent = asyncHandler(async (req, res) => {
  const booking = await bookingService.getOwnedBooking(req.params.bookingId, req.customer._id);

  if (booking.paymentStatus === PAYMENT_STATUS.PAID) {
    throw ApiError.conflict('This booking is already paid.', 'PAYMENT_ALREADY_PAID');
  }

  if (booking.paymentMethod !== PAYMENT_METHOD.GPAY) {
    throw ApiError.badRequest(
      'This booking is set to pay by cash on travel.',
      'PAYMENT_METHOD_NOT_ONLINE',
      { paymentMethod: booking.paymentMethod }
    );
  }

  return ok(
    res,
    {
      bookingCode: booking.bookingCode,
      payment: paymentService.buildIntent(booking),
      /**
       * Spelt out for the client, because the screen that opens a UPI app has
       * to explain what happens next or the customer will expect this server
       * to know they paid. It cannot: a direct transfer into the operator's
       * UPI ID has no status anyone can query, which is exactly why a
       * reference is asked for and checked.
       */
      verification: {
        required: true,
        instructions:
          'Pay the full amount in your UPI app, then copy the 12-digit UPI transaction ID (UTR) ' +
          'from the receipt and submit it here. We check it against our account and confirm your ' +
          'payment, usually within a few hours.',
      },
    },
    'OK'
  );
});

// --- POST /bookings/:bookingId/payment/acknowledge --------------------------

/**
 * The Completed and Confirm Paid actions, which the app shows only once the
 * payment has been verified. See `acknowledge` in payment.service.js for why
 * neither of them changes a status.
 */
const acknowledgePayment = asyncHandler(async (req, res) => {
  const booking = await bookingService.getOwnedBooking(req.params.bookingId, req.customer._id);
  const updated = await paymentService.acknowledge({
    booking,
    customer: req.customer,
    action: req.body.action,
  });

  try {
    socket.emitBookingUpdate(updated, 'booking:updated');
  } catch {
    // Logged inside the socket service.
  }

  return ok(
    res,
    { booking: updated.toPublicJSON() },
    req.body.action === 'completed'
      ? 'Thanks for confirming the travel is complete.'
      : 'Thanks for confirming your payment.'
  );
});

// --- POST /bookings/:bookingId/payment/reference ----------------------------

/**
 * Records the customer's claim that they have paid, with the reference from
 * their GPay receipt.
 *
 * This legacy flow is for bookings that used a direct UPI transfer. New GPay
 * bookings are verified through Razorpay's payment API instead.
 */
const submitPaymentReference = asyncHandler(async (req, res) => {
  const booking = await bookingService.getOwnedBooking(req.params.bookingId, req.customer._id);

  const updated = await paymentService.submitReference({
    booking,
    customer: req.customer,
    transactionId: req.body.transactionId,
  });

  // Best-effort, as everywhere: a notification must not fail the submission.
  try {
    socket.emitBookingUpdate(updated, 'booking:updated');
  } catch {
    // Logged inside the socket service; nothing useful to do here.
  }
  notificationService.notifyBooking('paymentSubmitted', updated).catch(() => {});
  // The admin queue is the point of this endpoint: somebody has to check it.
  void adminNotificationService.recordBooking('paymentSubmitted', updated);

  return ok(
    res,
    { booking: updated.toPublicJSON() },
    'Thanks. We are checking your payment and will confirm shortly.'
  );
});

// --- POST /bookings/:bookingId/payment/order --------------------------------

const createPaymentOrder = asyncHandler(async (req, res) => {
  const booking = await bookingService.getOwnedBooking(req.params.bookingId, req.customer._id);
  const payment = await paymentService.createRazorpayOrder({
    booking,
    customer: req.customer,
  });

  return ok(res, { payment }, 'Payment order ready.');
});

// --- POST /bookings/:bookingId/payment/verify ------------------------------

const verifyRazorpayPayment = asyncHandler(async (req, res) => {
  const booking = await bookingService.getOwnedBooking(req.params.bookingId, req.customer._id);
  const updated = await paymentService.verifyRazorpayPayment({
    booking,
    customer: req.customer,
    orderId: req.body.orderId,
    paymentId: req.body.paymentId,
    signature: req.body.signature,
  });

  socket.emitBookingUpdate(updated, 'booking:updated');
  return ok(
    res,
    { booking: updated.toPublicJSON() },
    'Payment recorded and awaiting operator confirmation.'
  );
});

// --- POST /bookings/:bookingId/payment/confirm-cash -------------------------

const confirmCashPayment = asyncHandler(async (req, res) => {
  const booking = await bookingService.getOwnedBooking(req.params.bookingId, req.customer._id);
  const updated = await paymentService.confirmCashPaid({
    booking,
    customer: req.customer,
  });

  socket.emitBookingUpdate(updated, 'booking:updated');
  return ok(res, { booking: updated.toPublicJSON() }, 'Cash payment confirmed.');
});

// --- GET /bookings ----------------------------------------------------------

const listBookings = asyncHandler(async (req, res) => {
  const { tab, status, page, limit } = req.query;

  const result = await bookingService.listBookings({
    customerId: req.customer._id,
    tab,
    status,
    page,
    limit,
  });

  return ok(res, {
    ...result,
    hasMore: result.page * result.limit < result.total,
  });
});

// --- GET /bookings/:bookingId -----------------------------------------------

/**
 * The photographs to show for a booking's vehicle.
 *
 * The snapshot on the booking is preferred, because that is the car as it was
 * presented when the customer chose it. A booking written before the gallery
 * was snapshotted has only a cover image, so the live vehicle is read as a
 * fallback - which is better than a details screen that shows one photo for an
 * old booking and five for a new one with no explanation.
 */
async function vehiclePhotosFor(booking) {
  const snapshot = (booking.vehicle?.imageUrls || []).map(toPublicUrl).filter(Boolean);
  if (snapshot.length) return snapshot;

  const cover = toPublicUrl(booking.vehicle?.imageUrl);

  if (!booking.vehicleId) return cover ? [cover] : [];

  try {
    // `lean()` because nothing here needs a Mongoose document - only the urls.
    const vehicle = await Vehicle.findById(booking.vehicleId).select('images').lean();
    const live = (vehicle?.images || [])
      .slice()
      .sort((a, b) => {
        if (Boolean(b.isPrimary) !== Boolean(a.isPrimary)) {
          return Number(Boolean(b.isPrimary)) - Number(Boolean(a.isPrimary));
        }
        return (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
      })
      .map((image) => toPublicUrl(image.url))
      .filter(Boolean);

    if (live.length) return live;
  } catch (err) {
    logger.warn(`Could not read photos for vehicle ${booking.vehicleId}: ${err.message}`);
  }

  return cover ? [cover] : [];
}

const getBooking = asyncHandler(async (req, res) => {
  const booking = await bookingService.getOwnedBooking(req.params.bookingId, req.customer._id);

  // Everything the cancellation sheet needs to decide what to show, computed
  // here so the client does not have to reimplement the fee policy.
  const canCancel = CANCELLABLE_STATUSES.includes(booking.bookingStatus);
  const { fee, waived } = canCancel
    ? await bookingService.computeCancellationFee(booking, null)
    : { fee: 0, waived: true };

  const body = booking.toPublicJSON();
  const photos = await vehiclePhotosFor(booking);

  if (body.vehicle) {
    body.vehicle.imageUrls = photos;
    // Keep the cover consistent with the gallery it now leads.
    body.vehicle.imageUrl = body.vehicle.imageUrl || photos[0] || null;
  }

  return ok(res, {
    booking: body,
    cancellation: {
      canCancel,
      estimatedFee: fee,
      feeWaived: waived,
      reasons: CANCELLATION_REASONS,
    },
  });
});

// --- POST /bookings/:bookingId/cancel ---------------------------------------

const cancelBooking = asyncHandler(async (req, res) => {
  const booking = await bookingService.getOwnedBooking(req.params.bookingId, req.customer._id);

  const updated = await bookingService.cancelBooking({
    booking,
    customer: req.customer,
    reason: req.body.reason,
    remarks: req.body.remarks,
  });

  void activityLog.record({
    action: ACTIVITY_ACTION.BOOKING_CANCELLED,
    customer: req.customer,
    req,
    metadata: {
      bookingCode: updated.bookingCode,
      reason: req.body.reason || null,
      fee: updated.cancellation?.fee || 0,
      feeWaived: Boolean(updated.cancellation?.feeWaived),
    },
  });

  return ok(
    res,
    {
      booking: updated.toPublicJSON(),
      cancellationFee: updated.cancellation?.fee || 0,
      feeWaived: Boolean(updated.cancellation?.feeWaived),
    },
    updated.cancellation?.fee
      ? `Booking cancelled. A cancellation fee of ${updated.fareBreakdown?.currencySymbol || ''}${updated.cancellation.fee} applies.`
      : 'Booking cancelled. No cancellation fee was charged.'
  );
});

// --- GET /bookings/:bookingId/cancellation-policy ---------------------------

/** What cancelling right now would cost, for the confirmation dialog. */
const getCancellationPolicy = asyncHandler(async (req, res) => {
  const booking = await bookingService.getOwnedBooking(req.params.bookingId, req.customer._id);

  if (!CANCELLABLE_STATUSES.includes(booking.bookingStatus)) {
    throw ApiError.conflict(
      `A booking that is ${booking.bookingStatus} can no longer be cancelled.`,
      'BOOKING_NOT_CANCELLABLE',
      { bookingStatus: booking.bookingStatus }
    );
  }

  const { fee, waived } = await bookingService.computeCancellationFee(booking, null);

  return ok(res, {
    canCancel: true,
    estimatedFee: fee,
    feeWaived: waived,
    currencySymbol: booking.fareBreakdown?.currencySymbol || '',
    reasons: CANCELLATION_REASONS,
    bookingStatus: booking.bookingStatus,
  });
});

module.exports = {
  acknowledgePayment,
  quoteHire,
  createBooking,
  getPaymentIntent,
  submitPaymentReference,
  createPaymentOrder,
  verifyRazorpayPayment,
  confirmCashPayment,
  listBookings,
  getBooking,
  cancelBooking,
  getCancellationPolicy,
};
