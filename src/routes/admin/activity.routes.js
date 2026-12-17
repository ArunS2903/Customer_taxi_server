'use strict';

const express = require('express');
const controller = require('../../controllers/admin/activity.controller');
const { validate } = require('../../middleware/validate');
const { requireAdmin } = require('../../middleware/adminAuth');
const schemas = require('../../validators/admin');

/**
 * Activity Logs: what customers do in the app.
 *
 * `/stats` is declared before the list so the two cannot be confused, and both
 * sit behind `requireAdmin` - this is customer usage data, not a record of
 * staff actions, so it is not restricted to a super admin. The admin audit
 * trail is the restricted one, and it lives on the Admin Users router.
 */
const router = express.Router();

router.use(requireAdmin);

/** GET /admin/activity/stats - the cards and the N-day chart. */
router.get('/stats', validate(schemas.statsQuerySchema, 'query'), controller.activityStats);

/** GET /admin/activity - the log table, filtered and paged. */
router.get('/', validate(schemas.listActivityQuerySchema, 'query'), controller.listActivity);

module.exports = router;
