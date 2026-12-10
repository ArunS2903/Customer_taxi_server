'use strict';

const express = require('express');

const { adminApiLimiter } = require('../../middleware/rateLimit');
const authRoutes = require('./auth.routes');
const bookingRoutes = require('./booking.routes');
const callBookingRoutes = require('./callBooking.routes');
const dashboardRoutes = require('./dashboard.routes');
const driverRoutes = require('./driver.routes');
const notificationRoutes = require('./notification.routes');
const userRoutes = require('./user.routes');
const vehicleRoutes = require('./vehicle.routes');

/**
 * Everything the Admin Web Application talks to, mounted at
 * `${API_PREFIX}/admin` by routes/index.js.
 *
 * Only the /auth subtree is reachable without a session; the guards for the
 * rest live on each feature router, so a new router cannot be added without
 * deciding what protects it.
 */
const router = express.Router();

router.use(adminApiLimiter);

router.use('/auth', authRoutes);
router.use('/dashboard', dashboardRoutes);
router.use('/vehicles', vehicleRoutes);
router.use('/drivers', driverRoutes);
router.use('/bookings', bookingRoutes);
router.use('/call-bookings', callBookingRoutes);
router.use('/notifications', notificationRoutes);
// Admin Users: accounts and the invitations that create them. Super-admin
// only, enforced inside the router so the guard travels with the routes.
router.use('/users', userRoutes);

module.exports = router;
