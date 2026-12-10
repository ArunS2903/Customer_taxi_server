'use strict';

const express = require('express');
const controller = require('../../controllers/admin/dashboard.controller');
const { requireAdmin } = require('../../middleware/adminAuth');
const { validate } = require('../../middleware/validate');
const { dashboardReportQuerySchema, revenueTrendQuerySchema } = require('../../validators/admin');

const router = express.Router();

// Every figure here is business data, so the whole subtree needs a session.
router.use(requireAdmin);

/** GET /admin/dashboard/summary - headline cards, report breakdown and recent bookings. */
router.get('/summary', validate(dashboardReportQuerySchema, 'query'), controller.summary);

/** GET /admin/dashboard/revenue-trend - continuous time-series revenue trend & growth/decline stats. */
router.get('/revenue-trend', validate(revenueTrendQuerySchema, 'query'), controller.revenueTrend);

/** GET /admin/dashboard/report - full filtered revenue report for Excel / PDF export. */
router.get('/report', validate(dashboardReportQuerySchema, 'query'), controller.revenueReport);

module.exports = router;
