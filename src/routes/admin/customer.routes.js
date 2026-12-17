'use strict';

const express = require('express');
const controller = require('../../controllers/admin/customer.controller');
const { validate } = require('../../middleware/validate');
const { requireAdmin } = require('../../middleware/adminAuth');
const schemas = require('../../validators/admin');

/**
 * Customers: everyone registered in the mobile app.
 *
 * Any signed-in admin may read this - it is the business data they work with
 * every day - but the guard is applied to the whole router so a route added
 * later inherits it rather than being reachable by accident.
 *
 * Blocking is not restricted to a super admin on purpose: an ordinary admin
 * fielding calls is the person who needs it, and every use is written to the
 * audit trail with their name on it.
 */
const router = express.Router();

router.use(requireAdmin);

/** GET /admin/customers - the register, with search, status and usage filters. */
router.get('/', validate(schemas.listCustomersQuerySchema, 'query'), controller.listCustomers);

/** GET /admin/customers/:customerId - one customer, with bookings and activity. */
router.get(
  '/:customerId',
  validate(schemas.customerIdParamSchema, 'params'),
  controller.getCustomer
);

/** GET /admin/customers/:customerId/activity - that customer's log. */
router.get(
  '/:customerId/activity',
  validate(schemas.customerIdParamSchema, 'params'),
  validate(schemas.customerActivityQuerySchema, 'query'),
  controller.getCustomerActivity
);

/** PATCH /admin/customers/:customerId/status - block or unblock the account. */
router.patch(
  '/:customerId/status',
  validate(schemas.customerIdParamSchema, 'params'),
  validate(schemas.updateCustomerStatusSchema),
  controller.updateCustomerStatus
);

module.exports = router;
