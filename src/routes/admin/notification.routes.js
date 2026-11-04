'use strict';

const express = require('express');
const controller = require('../../controllers/admin/notification.controller');
const { validate } = require('../../middleware/validate');
const { requireAdmin } = require('../../middleware/adminAuth');
const schemas = require('../../validators/booking');

const router = express.Router();

router.use(requireAdmin);

/** GET /admin/notifications - the feed, newest first. */
router.get(
  '/',
  validate(schemas.listAdminNotificationsQuerySchema, 'query'),
  controller.listNotifications
);

/**
 * GET /admin/notifications/unread-count - drives the sidebar badge.
 * Declared before /:notificationId so "unread-count" is not read as an id.
 */
router.get('/unread-count', controller.getUnreadCount);

/** POST /admin/notifications/read-all */
router.post('/read-all', controller.markAllRead);

/** POST /admin/notifications/:notificationId/read */
router.post(
  '/:notificationId/read',
  validate(schemas.notificationIdParamSchema, 'params'),
  controller.markRead
);

module.exports = router;
