'use strict';

const express = require('express');
const controller = require('../../controllers/admin/dashboard.controller');
const { requireAdmin } = require('../../middleware/adminAuth');
const { validate } = require('../../middleware/validate');
const { dashboardReportQuerySchema } = require('../../validators/admin');

const router = express.Router();

// Every figure here is business data, so the whole subtree needs a session.
router.use(requireAdmin);

/** GET /admin/dashboard/summary - headline cards, report breakdown and recent bookings. */
router.get('/summary', validate(dashboardReportQuerySchema, 'query'), controller.summary);

/** GET /admin/dashboard/report - full filtered revenue report for Excel / PDF export. */
router.get('/report', validate(dashboardReportQuerySchema, 'query'), controller.revenueReport);

module.exports = router;
