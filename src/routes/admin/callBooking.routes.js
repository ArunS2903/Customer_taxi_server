'use strict';

const express = require('express');
const controller = require('../../controllers/admin/callBooking.controller');
const { validate } = require('../../middleware/validate');
const { requireAdmin } = require('../../middleware/adminAuth');
const schemas = require('../../validators/callBooking');

const router = express.Router();

router.use(requireAdmin);

/** GET /admin/call-bookings - paginated list of call order bookings. */
router.get('/', validate(schemas.listCallBookingsQuerySchema, 'query'), controller.listCallBookings);

/** POST /admin/call-bookings - create a call order booking (reusing existing customer profile by phone). */
router.post('/', validate(schemas.createCallBookingSchema), controller.createCallBooking);

/** GET /admin/call-bookings/customers/identify?phone=... - live lookup by contact number. */
router.get(
  '/customers/identify',
  validate(schemas.identifyCustomerQuerySchema, 'query'),
  controller.identifyCustomer
);

/** GET /admin/call-bookings/customers/search?q=... - autocomplete lookup by name or phone. */
router.get(
  '/customers/search',
  validate(schemas.searchCustomersQuerySchema, 'query'),
  controller.searchCustomers
);

/** GET /admin/call-bookings/customers - customers with booking counts and repeat-customer filter. */
router.get(
  '/customers',
  validate(schemas.listCallCustomersQuerySchema, 'query'),
  controller.listCustomers
);

/** GET /admin/call-bookings/customers/:customerId/history - full customer booking history. */
router.get(
  '/customers/:customerId/history',
  validate(schemas.customerIdParamSchema, 'params'),
  controller.getCustomerHistory
);

module.exports = router;
