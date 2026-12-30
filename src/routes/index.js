'use strict';

const express = require('express');

const { requireAuth } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { bookingLimiter } = require('../middleware/rateLimit');
const schemas = require('../validators');
const vehicleSchemas = require('../validators/vehicle');

const authRoutes = require('./auth.routes');
const adminRoutes = require('./admin');
const webhookRoutes = require('./webhook.routes');
const customerController = require('../controllers/customer.controller');
const vehicleController = require('../controllers/vehicle.controller');
const fareController = require('../controllers/fare.controller');
const bookingController = require('../controllers/booking.controller');
const publicController = require('../controllers/public.controller');
const notificationController = require('../controllers/notification.controller');

const router = express.Router();

// --- Public -----------------------------------------------------------------

router.get('/public/health', publicController.health);
router.get('/public/app-config', publicController.getAppConfig);
router.get('/public/business-contact', publicController.getBusinessContact);
router.get('/public/vehicle-images/:imageId', publicController.getVehicleImage);

// --- Public webhooks --------------------------------------------------------

// Registered without JWT auth; verified via Meta verify token / HMAC signature.
router.use('/webhooks', webhookRoutes);

// --- Authentication ---------------------------------------------------------

router.use('/auth', authRoutes);

/**
 * --- Admin Web Application ------------------------------------------------
 *
 * Mounted before the customer routers so an admin path can never be shadowed
 * by one of them. Its own guards live inside; nothing here is reachable with a
 * customer token (see middleware/adminAuth.js).
 */
router.use('/admin', adminRoutes);

// --- Customer ---------------------------------------------------------------

const customerRouter = express.Router();
customerRouter.use(requireAuth);

customerRouter.get('/me', customerController.getMe);
customerRouter.put('/me', validate(schemas.updateProfileSchema), customerController.updateMe);
customerRouter.put(
  '/me/password',
  validate(schemas.changePasswordSchema),
  customerController.changePassword
);
customerRouter.get(
  '/me/bookings',
  validate(schemas.listBookingsQuerySchema, 'query'),
  customerController.getMyBookings
);

customerRouter.get('/me/addresses', customerController.listAddresses);
customerRouter.post(
  '/me/addresses',
  validate(schemas.savedAddressSchema),
  customerController.addAddress
);
customerRouter.delete(
  '/me/addresses/:addressId',
  validate(schemas.addressIdParamSchema, 'params'),
  customerController.deleteAddress
);

customerRouter.put(
  '/me/notification-preferences',
  validate(schemas.notificationPrefsSchema),
  customerController.updateNotificationPrefs
);
customerRouter.post(
  '/me/devices',
  validate(schemas.registerDeviceSchema),
  customerController.registerDevice
);

customerRouter.delete(
  '/me',
  validate(schemas.deleteAccountSchema),
  customerController.requestAccountDeletion
);

router.use('/customers', customerRouter);

// --- Vehicles and fares -----------------------------------------------------

/**
 * The catalogue is readable without a session so the home screen can render
 * categories during onboarding. Pricing a route requires authentication, since
 * it costs a Routes API call.
 */
router.get('/vehicles/types', vehicleController.listVehicleTypes);

/**
 * The fleet: individual vehicles with their photographs. New endpoints, so
 * nothing the Flutter client already calls is affected. Declared after
 * /vehicles/types so "types" is never matched as an id.
 */
router.get(
  '/vehicles',
  validate(vehicleSchemas.publicVehiclesQuerySchema, 'query'),
  vehicleController.listVehicles
);

/**
 * Which days a vehicle is already taken, for the date picker. Declared before
 * /vehicles/:vehicleId so "availability" is never read as part of an id.
 */
router.get(
  '/vehicles/:vehicleId/availability',
  validate(vehicleSchemas.vehicleAvailabilityQuerySchema, 'query'),
  vehicleController.getVehicleAvailability
);

router.get('/vehicles/:vehicleId', vehicleController.getVehicle);
router.post(
  '/fares/estimate',
  requireAuth,
  validate(schemas.fareEstimateSchema),
  fareController.estimate
);

// --- Bookings ---------------------------------------------------------------

/**
 * Quotes are read-only and available while a customer reviews a booking.
 * Creating the booking itself remains protected below.
 */
router.post(
  '/bookings/quote',
  validate(schemas.hireQuoteSchema),
  bookingController.quoteHire
);

const bookingRouter = express.Router();
bookingRouter.use(requireAuth);

bookingRouter.post(
  '/',
  bookingLimiter,
  validate(schemas.createBookingSchema),
  bookingController.createBooking
);
bookingRouter.get(
  '/',
  validate(schemas.listBookingsQuerySchema, 'query'),
  bookingController.listBookings
);
bookingRouter.get(
  '/:bookingId',
  validate(schemas.bookingIdParamSchema, 'params'),
  bookingController.getBooking
);

/**
 * Direct UPI: the intent that opens the customer's UPI app, and the reference
 * they bring back from it. See services/payment.service.js for why a reference
 * is needed at all.
 */
bookingRouter.post(
  '/:bookingId/payment/intent',
  validate(schemas.bookingIdParamSchema, 'params'),
  bookingController.getPaymentIntent
);
bookingRouter.post(
  '/:bookingId/payment/order',
  bookingLimiter,
  validate(schemas.bookingIdParamSchema, 'params'),
  bookingController.createPaymentOrder
);
bookingRouter.post(
  '/:bookingId/payment/verify',
  bookingLimiter,
  validate(schemas.bookingIdParamSchema, 'params'),
  validate(schemas.razorpayPaymentVerificationSchema),
  bookingController.verifyRazorpayPayment
);
bookingRouter.post(
  '/:bookingId/payment/confirm-cash',
  bookingLimiter,
  validate(schemas.bookingIdParamSchema, 'params'),
  bookingController.confirmCashPayment
);

/**
 * The customer's claim that they have paid, carrying the UTR from their UPI
 * receipt. Moves the booking to Awaiting Verification and no further.
 */
bookingRouter.post(
  '/:bookingId/payment/reference',
  bookingLimiter,
  validate(schemas.bookingIdParamSchema, 'params'),
  validate(schemas.paymentReferenceSchema),
  bookingController.submitPaymentReference
);

/**
 * POST /bookings/:bookingId/payment/acknowledge - Body: { action }
 *
 * The Completed and Confirm Paid actions, which the app offers only after the
 * payment has been verified. Records the customer's acknowledgement; changes
 * no status.
 */
bookingRouter.post(
  '/:bookingId/payment/acknowledge',
  bookingLimiter,
  validate(schemas.bookingIdParamSchema, 'params'),
  validate(schemas.paymentAcknowledgementSchema),
  bookingController.acknowledgePayment
);
bookingRouter.get(
  '/:bookingId/cancellation-policy',
  validate(schemas.bookingIdParamSchema, 'params'),
  bookingController.getCancellationPolicy
);
bookingRouter.post(
  '/:bookingId/cancel',
  validate(schemas.bookingIdParamSchema, 'params'),
  validate(schemas.cancelBookingSchema),
  bookingController.cancelBooking
);

router.use('/bookings', bookingRouter);

// --- Notifications ----------------------------------------------------------

const notificationRouter = express.Router();
notificationRouter.use(requireAuth);

notificationRouter.get(
  '/',
  validate(schemas.listNotificationsQuerySchema, 'query'),
  notificationController.listNotifications
);
notificationRouter.get('/unread-count', notificationController.getUnreadCount);
notificationRouter.post('/read-all', notificationController.markAllRead);
notificationRouter.post(
  '/:notificationId/read',
  validate(schemas.notificationIdParamSchema, 'params'),
  notificationController.markRead
);

router.use('/notifications', notificationRouter);

module.exports = router;
