'use strict';

const express = require('express');
const controller = require('../../controllers/admin/driver.controller');
const { validate } = require('../../middleware/validate');
const { requireAdmin } = require('../../middleware/adminAuth');
const schemas = require('../../validators/driver');

const router = express.Router();

// A roster carries personal data - licences, phone numbers, addresses - so the
// whole subtree needs a session.
router.use(requireAdmin);

/** GET /admin/drivers - filters, search, sorting, pagination. */
router.get('/', validate(schemas.listDriversQuerySchema, 'query'), controller.listDrivers);

/**
 * The two fixed paths are declared before /:id so "summary" and "options" are
 * not read as driver ids.
 */

/** GET /admin/drivers/summary - the roster counts behind the cards. */
router.get('/summary', controller.getSummary);

/** GET /admin/drivers/options - statuses, the next driver ID, and the fleet. */
router.get('/options', controller.getOptions);

/** POST /admin/drivers - create. JSON; a blank driverId is generated. */
router.post('/', validate(schemas.createDriverSchema), controller.createDriver);

/** GET /admin/drivers/:id */
router.get('/:id', validate(schemas.driverParamSchema, 'params'), controller.getDriver);

/** PUT /admin/drivers/:id - JSON, partial. */
router.put(
  '/:id',
  validate(schemas.driverParamSchema, 'params'),
  validate(schemas.updateDriverSchema),
  controller.updateDriver
);

/** PATCH /admin/drivers/:id/status - available / on trip / off duty / suspended. */
router.patch(
  '/:id/status',
  validate(schemas.driverParamSchema, 'params'),
  validate(schemas.updateStatusSchema),
  controller.updateStatus
);

/** DELETE /admin/drivers/:id - removes the roster entry, not trip history. */
router.delete('/:id', validate(schemas.driverParamSchema, 'params'), controller.deleteDriver);

module.exports = router;
