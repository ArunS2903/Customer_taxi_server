'use strict';

const asyncHandler = require('../../utils/asyncHandler');
const ApiError = require('../../utils/ApiError');
const { ok } = require('../../utils/ApiResponse');
const adminNotificationService = require('../../services/adminNotification.service');

/**
 * The panel's notification feed.
 *
 * Read state is resolved per admin from `readBy`, so the badge on one person's
 * screen is their own queue rather than a shared counter the earliest riser
 * clears for everybody.
 */

// --- GET /admin/notifications -----------------------------------------------

const listNotifications = asyncHandler(async (req, res) => {
  const { page, limit, unreadOnly, actionRequiredOnly } = req.query;

  const result = await adminNotificationService.list({
    adminId: req.admin._id,
    page,
    limit,
    unreadOnly,
    actionRequiredOnly,
  });

  return ok(res, {
    ...result,
    hasMore: result.page * result.limit < result.total,
  });
});

// --- GET /admin/notifications/unread-count ----------------------------------

/** Drives the sidebar badge. Deliberately cheap: two counts, no documents. */
const getUnreadCount = asyncHandler(async (req, res) =>
  ok(res, await adminNotificationService.unreadCount(req.admin._id), 'OK')
);

// --- POST /admin/notifications/:notificationId/read -------------------------

const markRead = asyncHandler(async (req, res) => {
  const notification = await adminNotificationService.markRead({
    adminId: req.admin._id,
    notificationId: req.params.notificationId,
  });

  if (!notification) {
    throw ApiError.notFound('Notification not found.', 'NOTIFICATION_NOT_FOUND');
  }

  return ok(res, { notification }, 'Marked as read.');
});

// --- POST /admin/notifications/read-all -------------------------------------

const markAllRead = asyncHandler(async (req, res) => {
  const updated = await adminNotificationService.markAllRead(req.admin._id);
  return ok(
    res,
    { updated },
    updated ? `${updated} notification${updated === 1 ? '' : 's'} marked as read.` : 'Nothing unread.'
  );
});

module.exports = {
  listNotifications,
  getUnreadCount,
  markRead,
  markAllRead,
};
