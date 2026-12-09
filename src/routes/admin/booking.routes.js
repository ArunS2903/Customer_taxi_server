'use strict';

const express = require('express');
const controller = require('../../controllers/admin/booking.controller');
const { validate } = require('../../middleware/validate');
const { requireAdmin } = require('../../middleware/adminAuth');
const schemas = require('../../validators/booking');

const router = express.Router();

// Bookings carry customer contact details and money; the subtree needs a session.
router.use(requireAdmin);

/** GET /admin/bookings - filters, search, sorting, pagination. */
router.get('/', validate(schemas.listBookingsQuerySchema, 'query'), controller.listBookings);

/**
 * The fixed paths come before /:bookingId so "summary", "options" and
 * "reconcile-availability" are not read as booking ids.
 */

/** GET /admin/bookings/summary - booking and payment counts, money collected. */
router.get('/summary', controller.getSummary);

/** GET /admin/bookings/options - the status and payment vocabularies. */
router.get('/options', controller.getOptions);

/**
 * POST /admin/bookings/reconcile-availability
 *
 * Recomputes every vehicle's availability flag from its live bookings. A repair
 * tool for drift, not part of the normal flow.
 */
router.post('/reconcile-availability', controller.reconcileAvailability);

/** GET /admin/bookings/vehicle/:vehicleId/calendar - which days are held. */
router.get('/vehicle/:vehicleId/calendar', controller.getVehicleCalendar);

/** GET /admin/bookings/:bookingId */
router.get('/:bookingId', validate(schemas.bookingIdParamSchema, 'params'), controller.getBooking);

/** PATCH /admin/bookings/:bookingId/status - validated against the transition map. */
router.patch(
  '/:bookingId/status',
  validate(schemas.bookingIdParamSchema, 'params'),
  validate(schemas.updateStatusSchema),
  controller.updateStatus
);

// --- Driver allocation ------------------------------------------------------

/** GET /admin/bookings/:bookingId/drivers - who can take this booking. */
router.get(
  '/:bookingId/drivers',
  validate(schemas.bookingIdParamSchema, 'params'),
  controller.getDriverOptions
);

/**
 * POST /admin/bookings/:bookingId/driver
 *
 * Allocates a driver and texts the customer their details. This is the only
 * route that writes `booking.driver`; the status endpoint above deliberately
 * cannot, so a booking can never claim a driver is assigned without naming one.
 */
router.post(
  '/:bookingId/driver',
  validate(schemas.bookingIdParamSchema, 'params'),
  validate(schemas.allocateDriverSchema),
  controller.allocateDriver
);

/** DELETE /admin/bookings/:bookingId/driver - take the driver back off. */
router.delete(
  '/:bookingId/driver',
  validate(schemas.bookingIdParamSchema, 'params'),
  validate(schemas.releaseDriverSchema),
  controller.releaseDriver
);

// --- Payments ---------------------------------------------------------------

/**
 * The two routes that can set a payment to Paid, and the one that turns a
 * claim down. Nothing a customer calls can reach Paid - that is the whole
 * point of this module, and the reason these sit behind requireAdmin.
 */

/** POST /admin/bookings/:bookingId/payment/verify - confirm an online payment. */
router.post(
  '/:bookingId/payment/verify',
  validate(schemas.bookingIdParamSchema, 'params'),
  validate(schemas.verifyPaymentSchema),
  controller.verifyPayment
);

/** POST /admin/bookings/:bookingId/payment/reject - reference did not match. */
router.post(
  '/:bookingId/payment/reject',
  validate(schemas.bookingIdParamSchema, 'params'),
  validate(schemas.rejectPaymentSchema),
  controller.rejectPayment
);

/** POST /admin/bookings/:bookingId/payment/collect - cash taken on arrival. */
router.post(
  '/:bookingId/payment/collect',
  validate(schemas.bookingIdParamSchema, 'params'),
  validate(schemas.collectCashSchema),
  controller.collectCash
);

/** PATCH /admin/bookings/:bookingId/payment-status - mark payment Paid or Unpaid. */
router.patch(
  '/:bookingId/payment-status',
  validate(schemas.bookingIdParamSchema, 'params'),
  validate(schemas.updatePaymentStatusSchema),
  controller.updatePaymentStatus
);

module.exports = router;
