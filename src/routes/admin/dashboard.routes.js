'use strict';

const express = require('express');
const controller = require('../../controllers/admin/dashboard.controller');
const { requireAdmin } = require('../../middleware/adminAuth');

const router = express.Router();

// Every figure here is business data, so the whole subtree needs a session.
router.use(requireAdmin);

/** GET /admin/dashboard/summary - the headline cards and recent bookings. */
router.get('/summary', controller.summary);

module.exports = router;
