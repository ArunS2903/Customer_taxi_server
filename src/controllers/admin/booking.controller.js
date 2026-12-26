'use strict';

const mongoose = require('mongoose');

const Booking = require('../../models/Booking');
const Vehicle = require('../../models/Vehicle');
const VehicleHold = require('../../models/VehicleHold');
const ApiError = require('../../utils/ApiError');
const asyncHandler = require('../../utils/asyncHandler');
const logger = require('../../config/logger');
const { ok, paginated } = require('../../utils/ApiResponse');
const bookingService = require('../../services/booking.service');
const paymentService = require('../../services/payment.service');
const notificationService = require('../../services/notification.service');
const adminNotificationService = require('../../services/adminNotification.service');
const hireService = require('../../services/hire.service');
const driverAllocationService = require('../../services/driverAllocation.service');
const activityLog = require('../../services/activityLog.service');
const socket = require('../../services/socket');
const { AUDIT_ACTION } = require('../../constants/admin');
const {
  BOOKING_STATUS,
  BOOKING_STATUS_TRANSITIONS,
  BOOKING_STATUS_VALUES,
  BOOKING_TYPE_VALUES,
  PAYMENT_METHOD,
  PAYMENT_METHOD_VALUES,
  PAYMENT_STATUS,
  PAYMENT_STATUS_VALUES,
  TERMINAL_STATUSES,
  UNSETTLED_PAYMENT_STATUSES,
} = require('../../constants/domain');

/**
 * Bookings and payments, for the admin panel.
 *
 * The one rule this file exists to enforce: a payment becomes `Paid` only
 * through `verifyPayment` or `collectCash`, both of which require an
 * authenticated admin and both of which record who decided it. Nothing a
 * customer sends can reach that state - see services/payment.service.js.
 */

async function findBookingOr404(bookingId) {
  if (!mongoose.isValidObjectId(bookingId)) {
    throw ApiError.notFound('Booking not found.', 'BOOKING_NOT_FOUND');
  }

  const booking = await Booking.findById(bookingId);
  if (!booking) {
    throw ApiError.notFound('Booking not found.', 'BOOKING_NOT_FOUND');
  }
  return booking;
}

// --- GET /admin/bookings ----------------------------------------------------

const listBookings = asyncHandler(async (req, res) => {
  const {
    page,
    limit,
    bookingStatus,
    paymentStatus,
    paymentMethod,
    bookingType,
    vehicleId,
    customerId,
    awaitingVerification,
    driverAllocated,
    from,
    to,
    search,
    sortBy,
    sortDir,
  } = req.query;

  const query = {};

  if (bookingStatus) query.bookingStatus = bookingStatus;
  if (paymentStatus) query.paymentStatus = paymentStatus;
  if (paymentMethod) query.paymentMethod = paymentMethod;
  if (bookingType) query.bookingType = bookingType;
  if (vehicleId) query.vehicleId = vehicleId;
  if (customerId) query.customerId = customerId;

  // The payment queue. An explicit `false` asks for everything else.
  if (awaitingVerification === true) {
    query.paymentStatus = PAYMENT_STATUS.AWAITING_VERIFICATION;
  } else if (awaitingVerification === false) {
    query.paymentStatus = { $ne: PAYMENT_STATUS.AWAITING_VERIFICATION };
  }

  /**
   * Allocated or not.
   *
   * Tested on the driver's name rather than on `driver` existing, matching the
   * `isDriverAllocated` virtual - an empty sub-document is still an object, and
   * a query that disagreed with the virtual would list bookings the panel then
   * rendered as unallocated.
   */
  if (driverAllocated === true) {
    query['driver.name'] = { $exists: true, $nin: [null, ''] };
  } else if (driverAllocated === false) {
    query['driver.name'] = { $in: [null, ''] };
  }

  /**
   * A date range matches bookings whose hire *overlaps* the window, not ones
   * that start inside it. Asking "what is out this week" must include the hire
   * that started last Friday and comes back on Tuesday.
   */
  if (from || to) {
    const overlap = {};
    if (to) overlap['hire.startAt'] = { $lte: to };
    if (from) overlap['hire.endAt'] = { $gte: from };
    Object.assign(query, overlap);
  }

  if (search) {
    /**
     * Escaped, because an unescaped regex from a query string is both a
     * correctness bug and a denial-of-service risk. Covers what an operator
     * with a customer on the phone would actually have to hand.
     */
    const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(escaped, 'i');
    query.$or = [
      { bookingCode: pattern },
      { customerName: pattern },
      { customerPhone: pattern },
      { 'vehicle.registrationNumber': pattern },
      { 'vehicle.name': pattern },
      { 'payment.transactionId': pattern },
    ];
  }

  const sort = { [sortBy]: sortDir === 'asc' ? 1 : -1 };

  const [items, total] = await Promise.all([
    Booking.find(query)
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit),
    Booking.countDocuments(query),
  ]);

  return paginated(
    res,
    items.map((booking) => booking.toAdminListJSON()),
    { page, limit, total },
  );
});

// --- GET /admin/bookings/summary --------------------------------------------

/**
 * The headline figures for the bookings page.
 *
 * Revenue counts verified money only - `paymentStatus: Paid` - rather than
 * completed bookings. That differs from the dashboard's revenue card on
 * purpose: this page is about what has actually been collected, and a completed
 * hire whose cash was never handed over is not revenue.
 */
const getSummary = asyncHandler(async (req, res) => {
  const [statusRows, paymentRows, collected, outstanding, todayCount, awaitingDriver] =
    await Promise.all([
      Booking.aggregate([{ $group: { _id: '$bookingStatus', count: { $sum: 1 } } }]),
      Booking.aggregate([{ $group: { _id: '$paymentStatus', count: { $sum: 1 } } }]),

      Booking.aggregate([
        { $match: { paymentStatus: PAYMENT_STATUS.PAID } },
        {
          $group: {
            _id: null,
            total: { $sum: { $ifNull: ['$payment.amount', '$estimatedFare'] } },
            count: { $sum: 1 },
          },
        },
      ]),

      Booking.aggregate([
        {
          $match: {
            paymentStatus: { $in: UNSETTLED_PAYMENT_STATUSES },
            bookingStatus: { $nin: TERMINAL_STATUSES },
          },
        },
        {
          $group: {
            _id: null,
            total: { $sum: { $ifNull: ['$payment.amount', '$estimatedFare'] } },
            count: { $sum: 1 },
          },
        },
      ]),

      (() => {
        const start = new Date();
        start.setHours(0, 0, 0, 0);
        return Booking.countDocuments({ createdAt: { $gte: start } });
      })(),

      /**
       * Live bookings with nobody allocated: the driver queue.
       *
       * Not derivable from `byStatus`, which is why it is its own count. A
       * booking can be Confirmed with no driver and In Progress with one, so
       * "needs a driver" is a question about `driver`, not about status.
       *
       * Tested on `driver.name` to match the `isDriverAllocated` virtual - an
       * empty sub-document is still an object, and a count that disagreed with
       * the badge the panel then renders would be worse than no count.
       */
      Booking.countDocuments({
        bookingStatus: { $nin: TERMINAL_STATUSES },
        'driver.name': { $in: [null, ''] },
      }),
    ]);

  const byStatus = Object.fromEntries(statusRows.map((row) => [row._id, row.count]));
  const byPaymentStatus = Object.fromEntries(paymentRows.map((row) => [row._id, row.count]));

  const total = statusRows.reduce((sum, row) => sum + row.count, 0);

  return ok(
    res,
    {
      bookings: {
        total,
        today: todayCount,
        byStatus,
        pending: byStatus[BOOKING_STATUS.PENDING] || 0,
        confirmed: byStatus[BOOKING_STATUS.CONFIRMED] || 0,
        active:
          (byStatus[BOOKING_STATUS.DRIVER_ASSIGNED] || 0) +
          (byStatus[BOOKING_STATUS.DRIVER_ARRIVED] || 0) +
          (byStatus[BOOKING_STATUS.IN_PROGRESS] || 0),
        completed: byStatus[BOOKING_STATUS.COMPLETED] || 0,
        cancelled: byStatus[BOOKING_STATUS.CANCELLED] || 0,

        /** Live bookings with no driver on them yet. */
        awaitingDriver,
      },

      payments: {
        byStatus: byPaymentStatus,
        awaitingVerification: byPaymentStatus[PAYMENT_STATUS.AWAITING_VERIFICATION] || 0,
        pending: byPaymentStatus[PAYMENT_STATUS.PENDING] || 0,
        paid: byPaymentStatus[PAYMENT_STATUS.PAID] || 0,

        collected: Math.round(collected[0]?.total || 0),
        collectedCount: collected[0]?.count || 0,
        outstanding: Math.round(outstanding[0]?.total || 0),
        outstandingCount: outstanding[0]?.count || 0,

        basis: 'Collected counts verified payments only',
      },
    },
    'OK',
  );
});

// --- GET /admin/bookings/options --------------------------------------------

/** The vocabularies the filters and the status menu render. */
const getOptions = asyncHandler(async (req, res) =>
  ok(
    res,
    {
      bookingStatuses: BOOKING_STATUS_VALUES,
      bookingTypes: BOOKING_TYPE_VALUES,
      paymentStatuses: PAYMENT_STATUS_VALUES,
      paymentMethods: PAYMENT_METHOD_VALUES,
      /**
       * Served rather than reimplemented in the panel, so the status menu can
       * offer exactly the moves the API will accept instead of offering all of
       * them and being refused.
       */
      statusTransitions: BOOKING_STATUS_TRANSITIONS,
      gpayEnabled: paymentService.isGpayEnabled(),
    },
    'OK',
  ),
);

// --- GET /admin/bookings/:bookingId -----------------------------------------

const getBooking = asyncHandler(async (req, res) => {
  const booking = await findBookingOr404(req.params.bookingId);

  /**
   * The live vehicle alongside the snapshot, so the panel can show both "what
   * went out" and "where that car is now" - they diverge as soon as the vehicle
   * is re-priced or taken off the road.
   */
  let vehicle = null;
  if (booking.vehicleId) {
    const live = await Vehicle.findById(booking.vehicleId);
    vehicle = live ? live.toAdminJSON() : null;
  }

  return ok(
    res,
    {
      booking: booking.toAdminJSON(),
      vehicle,
      allowedTransitions: BOOKING_STATUS_TRANSITIONS[booking.bookingStatus] || [],
    },
    'OK',
  );
});

// --- PATCH /admin/bookings/:bookingId/status --------------------------------

const updateStatus = asyncHandler(async (req, res) => {
  const booking = await findBookingOr404(req.params.bookingId);
  const previous = booking.bookingStatus;

  const updated = await bookingService.changeStatus({
    booking,
    admin: req.admin,
    status: req.body.status,
    note: req.body.note,
  });

  void activityLog.recordAudit({
    action: AUDIT_ACTION.BOOKING_STATUS_CHANGED,
    admin: req.admin,
    req,
    targetType: 'booking',
    targetId: updated._id,
    targetLabel: updated.bookingCode,
    changes: { bookingStatus: { from: previous, to: updated.bookingStatus } },
  });

  void adminNotificationService.recordBooking('statusChanged', updated);

  return ok(
    res,
    {
      booking: updated.toAdminJSON(),
      allowedTransitions: BOOKING_STATUS_TRANSITIONS[updated.bookingStatus] || [],
    },
    `Booking ${updated.bookingCode} is now ${updated.bookingStatus}.`,
  );
});

// --- Driver allocation ------------------------------------------------------

/**
 * GET /admin/bookings/:bookingId/drivers
 *
 * Who could take this booking, each marked available or not and why.
 *
 * The whole active roster is returned rather than only the free drivers,
 * because an operator who cannot see a name assumes the record is missing and
 * goes looking for it. "Rahul - already on TX-000042" answers the question the
 * absence would have raised.
 */
const getDriverOptions = asyncHandler(async (req, res) => {
  const booking = await findBookingOr404(req.params.bookingId);
  const drivers = await driverAllocationService.availableDrivers(booking);

  return ok(
    res,
    {
      bookingId: booking._id.toString(),
      bookingCode: booking.bookingCode,
      hire: booking.hireJSON(),
      currentDriver: booking.driverJSON({ forAdmin: true }),
      driverAllocationStatus: booking.driverAllocationStatus,
      drivers,
      availableCount: drivers.filter((driver) => driver.isAvailable).length,
    },
    'OK',
  );
});

/**
 * POST /admin/bookings/:bookingId/driver
 *
 * Allocates a driver, moves the booking to Driver Assigned, and texts the
 * customer the driver's name and number.
 *
 * The SMS is the point of this endpoint as far as the customer is concerned, so
 * it is awaited rather than fired and forgotten - the response says whether it
 * went, and the panel shows that. It still cannot fail the allocation: the
 * booking write has already committed by then, and `notifyCustomerOfAllocation`
 * swallows its own errors and records them on the booking.
 */
const allocateDriver = asyncHandler(async (req, res) => {
  const booking = await findBookingOr404(req.params.bookingId);

  const {
    booking: updated,
    driver,
    previousStatus,
    previousDriverName,
  } = await driverAllocationService.allocateDriver({
    booking,
    driverId: req.body.driverId,
    admin: req.admin,
    note: req.body.note,
  });

  void activityLog.recordAudit({
    action: AUDIT_ACTION.BOOKING_DRIVER_ALLOCATED,
    admin: req.admin,
    req,
    targetType: 'booking',
    targetId: updated._id,
    targetLabel: updated.bookingCode,
    changes: {
      driver: { from: previousDriverName, to: driver.fullName },
      driverCode: driver.driverId,
      ...(previousStatus === updated.bookingStatus
        ? {}
        : {
            bookingStatus: { from: previousStatus, to: updated.bookingStatus },
          }),
    },
  });

  try {
    socket.emitBookingUpdate(updated, 'booking:updated');
  } catch {
    // Logged inside the socket service.
  }

  await Promise.all([
    driverAllocationService.notifyCustomerOfAllocation(updated),
    driverAllocationService.notifyDriverOfAllocation(updated, driver),
  ]);

  // Re-read so the response carries the SMS and driver email outcomes written just above.
  const fresh = (await Booking.findById(updated._id)) || updated;

  void adminNotificationService.recordBooking('driverAllocated', fresh);

  const smsSent = Boolean(fresh.driver?.smsSentAt);
  const driverEmailSent = Boolean(fresh.driver?.emailSentAt);

  return ok(
    res,
    {
      booking: fresh.toAdminJSON(),
      allowedTransitions: BOOKING_STATUS_TRANSITIONS[fresh.bookingStatus] || [],
      sms: {
        sent: smsSent,
        to: fresh.driver?.smsTo || null,
        error: fresh.driver?.smsError || null,
      },
      driverEmail: {
        sent: driverEmailSent,
        to: fresh.driver?.emailTo || null,
        error: fresh.driver?.emailError || null,
      },
    },
    `${driver.fullName} allocated to ${fresh.bookingCode}. ` +
      (smsSent
        ? 'The customer has been texted the driver details. '
        : 'The customer could not be texted - they can still see the driver in the app. ') +
      (driverEmailSent
        ? `Directions email sent to ${fresh.driver.emailTo}.`
        : fresh.driver?.emailError || 'Driver email was not sent.'),
  );
});

/**
 * DELETE /admin/bookings/:bookingId/driver
 *
 * Takes the driver off, winding Driver Assigned back to Confirmed.
 *
 * No SMS: "your driver has been unassigned" is alarming and actionable by
 * nobody. The customer sees the status change in the app, and the next
 * allocation texts them the replacement - which is the message that is actually
 * worth their phone buzzing.
 */
const releaseDriver = asyncHandler(async (req, res) => {
  const booking = await findBookingOr404(req.params.bookingId);

  const {
    booking: updated,
    previousStatus,
    releasedName,
  } = await driverAllocationService.releaseDriver({
    booking,
    admin: req.admin,
    reason: req.body?.reason,
  });

  void activityLog.recordAudit({
    action: AUDIT_ACTION.BOOKING_DRIVER_RELEASED,
    admin: req.admin,
    req,
    targetType: 'booking',
    targetId: updated._id,
    targetLabel: updated.bookingCode,
    changes: {
      driver: { from: releasedName, to: null },
      ...(previousStatus === updated.bookingStatus
        ? {}
        : {
            bookingStatus: { from: previousStatus, to: updated.bookingStatus },
          }),
      reason: req.body?.reason || null,
    },
  });

  try {
    socket.emitBookingUpdate(updated, 'booking:updated');
  } catch {
    // Logged inside the socket service.
  }

  void adminNotificationService.recordBooking('driverReleased', updated);

  return ok(
    res,
    {
      booking: updated.toAdminJSON(),
      allowedTransitions: BOOKING_STATUS_TRANSITIONS[updated.bookingStatus] || [],
    },
    `${releasedName} removed from ${updated.bookingCode}.`,
  );
});

// --- POST /admin/bookings/:bookingId/payment/verify -------------------------

/**
 * Manually confirms a legacy direct-UPI payment. Razorpay payments must use
 * the customer payment flow, which checks the provider directly.
 *
 * The admin is expected to have matched the customer's reference against the
 * bank credit before calling this; nothing here can check that for them, which
 * is precisely why it is a deliberate human action rather than something the
 * app triggers on its own.
 */
const verifyPayment = asyncHandler(async (req, res) => {
  const booking = await findBookingOr404(req.params.bookingId);

  const updated = await paymentService.verify({
    booking,
    admin: req.admin,
    note: req.body.note,
  });

  void activityLog.recordAudit({
    action: AUDIT_ACTION.BOOKING_PAYMENT_VERIFIED,
    admin: req.admin,
    req,
    targetType: 'booking',
    targetId: updated._id,
    targetLabel: updated.bookingCode,
    changes: {
      paymentStatus: { from: booking.paymentStatus, to: PAYMENT_STATUS.PAID },
      transactionId: updated.payment?.transactionId || null,
      amount: updated.payment?.amount ?? null,
    },
  });

  try {
    socket.emitBookingUpdate(updated, 'booking:updated');
  } catch {
    // Logged in the socket service.
  }
  notificationService.notifyBooking('paymentConfirmed', updated).catch(() => {});
  void adminNotificationService.recordBooking('paymentVerified', updated);

  return ok(res, { booking: updated.toAdminJSON() }, 'Payment verified and marked paid.');
});

// --- POST /admin/bookings/:bookingId/payment/reject -------------------------

const rejectPayment = asyncHandler(async (req, res) => {
  const booking = await findBookingOr404(req.params.bookingId);

  const updated = await paymentService.reject({
    booking,
    admin: req.admin,
    reason: req.body.reason,
  });

  void activityLog.recordAudit({
    action: AUDIT_ACTION.BOOKING_PAYMENT_REJECTED,
    admin: req.admin,
    req,
    targetType: 'booking',
    targetId: updated._id,
    targetLabel: updated.bookingCode,
    changes: {
      reason: req.body.reason,
      rejectedReference: booking.payment?.transactionId || null,
    },
  });

  try {
    socket.emitBookingUpdate(updated, 'booking:updated');
  } catch {
    // Logged in the socket service.
  }
  // The customer has to know, or they will wait forever for a confirmation.
  notificationService.notifyBooking('paymentRejected', updated).catch(() => {});

  return ok(
    res,
    { booking: updated.toAdminJSON() },
    'Payment reference rejected. The customer has been asked to submit it again.',
  );
});

// --- POST /admin/bookings/:bookingId/payment/collect ------------------------

/** Records cash taken on arrival. The other route to `Paid`. */
const collectCash = asyncHandler(async (req, res) => {
  const booking = await findBookingOr404(req.params.bookingId);

  if (booking.paymentMethod !== PAYMENT_METHOD.CASH) {
    throw ApiError.badRequest(
      `This booking is set to pay by ${booking.paymentMethod}. Verify the online payment instead.`,
      'PAYMENT_METHOD_NOT_CASH',
      { paymentMethod: booking.paymentMethod },
    );
  }

  const updated = await paymentService.markCashCollected({
    booking,
    admin: req.admin,
    note: req.body.note,
  });

  void activityLog.recordAudit({
    action: AUDIT_ACTION.BOOKING_PAYMENT_VERIFIED,
    admin: req.admin,
    req,
    targetType: 'booking',
    targetId: updated._id,
    targetLabel: updated.bookingCode,
    changes: {
      paymentStatus: { from: booking.paymentStatus, to: PAYMENT_STATUS.PAID },
      method: PAYMENT_METHOD.CASH,
      amount: updated.payment?.amount ?? null,
    },
  });

  try {
    socket.emitBookingUpdate(updated, 'booking:updated');
  } catch {
    // Logged in the socket service.
  }
  notificationService.notifyBooking('paymentConfirmed', updated).catch(() => {});
  void adminNotificationService.recordBooking('paymentVerified', updated);

  return ok(res, { booking: updated.toAdminJSON() }, 'Cash recorded. Booking marked paid.');
});

// --- PATCH /admin/bookings/:bookingId/payment-status ------------------------

/** Admin-controlled payment status transition: Paid or Unpaid (Paid is final). */
const updatePaymentStatus = asyncHandler(async (req, res) => {
  const booking = await findBookingOr404(req.params.bookingId);
  const previous = booking.paymentStatus;

  const updated = await paymentService.adminSetPaymentStatus({
    booking,
    admin: req.admin,
    status: req.body.status,
    note: req.body.note,
  });

  void activityLog.recordAudit({
    action: AUDIT_ACTION.BOOKING_PAYMENT_VERIFIED,
    admin: req.admin,
    req,
    targetType: 'booking',
    targetId: updated._id,
    targetLabel: updated.bookingCode,
    changes: {
      paymentStatus: { from: previous, to: updated.paymentStatus },
    },
  });

  try {
    socket.emitBookingUpdate(updated, 'booking:updated');
  } catch {
    // Logged in the socket service.
  }

  if (updated.paymentStatus === PAYMENT_STATUS.PAID && previous !== PAYMENT_STATUS.PAID) {
    notificationService.notifyBooking('paymentConfirmed', updated).catch(() => {});
    void adminNotificationService.recordBooking('paymentVerified', updated);
  }

  return ok(
    res,
    { booking: updated.toAdminJSON() },
    `Payment status updated to ${updated.paymentStatus}.`,
  );
});

// --- GET /admin/bookings/vehicle/:vehicleId/calendar ------------------------

/**
 * Which days a vehicle is held, and by which booking.
 *
 * Reads the holds rather than the bookings, so it reports what the lock
 * actually believes. If those two ever disagree, this is the endpoint that
 * shows it - which is worth more than a prettier query over bookings.
 */
const getVehicleCalendar = asyncHandler(async (req, res) => {
  const { vehicleId } = req.params;

  if (!mongoose.isValidObjectId(vehicleId)) {
    throw ApiError.notFound('Vehicle not found.', 'VEHICLE_NOT_FOUND');
  }

  const from = req.query.from ? new Date(req.query.from) : new Date();
  const to = req.query.to
    ? new Date(req.query.to)
    : new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);

  const days = VehicleHold.dayKeysFor(from, to);

  const holds = await VehicleHold.find({ vehicleId, day: { $in: days } })
    .sort({ day: 1 })
    .select('day bookingId bookingCode');

  return ok(
    res,
    {
      from,
      to,
      heldDays: holds.map((hold) => ({
        day: hold.day,
        bookingId: hold.bookingId.toString(),
        bookingCode: hold.bookingCode || null,
      })),
    },
    'OK',
  );
});

// --- Reconciliation ---------------------------------------------------------

/**
 * POST /admin/bookings/reconcile-availability
 *
 * Recomputes every vehicle's `availabilityStatus` from its live bookings.
 *
 * A repair tool, not part of the normal flow. The flag is maintained on every
 * booking, cancellation and completion, but it is a derived value, and derived
 * values drift - a crash between writing a booking and syncing the flag would
 * leave a committed car reading Available. Rather than pretend that cannot
 * happen, there is one button that puts it right.
 */
const reconcileAvailability = asyncHandler(async (req, res) => {
  const vehicles = await Vehicle.find({}).select('_id registrationNumber availabilityStatus');

  let changed = 0;
  for (const vehicle of vehicles) {
    const before = vehicle.availabilityStatus;
    const after = await hireService.syncVehicleAvailability(vehicle._id);
    if (after && after.availabilityStatus !== before) changed += 1;
  }

  logger.info(
    `Availability reconciled by ${req.admin.username}: ${changed} of ${vehicles.length} vehicle(s) corrected.`,
  );

  return ok(
    res,
    { checked: vehicles.length, corrected: changed },
    changed
      ? `${changed} vehicle${changed === 1 ? '' : 's'} corrected.`
      : 'Every vehicle was already correct.',
  );
});

module.exports = {
  listBookings,
  getSummary,
  getOptions,
  getBooking,
  updateStatus,
  getDriverOptions,
  allocateDriver,
  releaseDriver,
  verifyPayment,
  rejectPayment,
  collectCash,
  updatePaymentStatus,
  getVehicleCalendar,
  reconcileAvailability,
};
