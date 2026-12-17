'use strict';

const mongoose = require('mongoose');
const ActivityLog = require('../../models/ActivityLog');
const AdminAuditLog = require('../../models/AdminAuditLog');
const Admin = require('../../models/Admin');
const Customer = require('../../models/Customer');
const asyncHandler = require('../../utils/asyncHandler');
const { ok } = require('../../utils/ApiResponse');
const {
  startOfToday,
  daysAgo,
  safeRegex,
  timezoneOffsetString,
  dayKeysBetween,
} = require('../../utils/adminQuery');
const {
  ACTIVITY_ACTION,
  ACTIVE_USE_ACTIONS,
  ADMIN_STATUS,
  AUDIT_ACTION,
} = require('../../constants/admin');
const { CUSTOMER_STATUS } = require('../../constants/domain');

/**
 * The Activity Logs page: how many customers are using the app, who they are,
 * and what they did.
 *
 * Where the numbers come from, and why from two places
 * ---------------------------------------------------
 * "Active customers" is counted from `Customer.lastLoginAt`, not from the log.
 * The log is best-effort - a write failure never fails a customer's request,
 * and old rows are prunable - so a headline count taken from it would drift
 * downward over time and disagree with the Customers page. The log answers the
 * other half: *what* happened, in order, with the IP and the platform.
 *
 * The chart's "active" series is necessarily log-derived, because a day in the
 * past cannot be recovered from a single `lastLoginAt` field: that field only
 * remembers the most recent day. It is therefore labelled as distinct
 * customers seen in the log, and the cards above it keep their own basis.
 */

const DAY_LABEL = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short' });

function dayLabel(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return DAY_LABEL.format(new Date(y, m - 1, d));
}

function toObjectId(value) {
  return new mongoose.Types.ObjectId(String(value));
}

// --- GET /admin/activity ----------------------------------------------------

/**
 * The customer activity log, newest first.
 *
 * `search` matches the denormalised name / phone / email on the row rather
 * than joining to the customer: the denormalised copy is the whole reason
 * those fields are on the log, and it keeps a row findable after the account
 * it belonged to has been deleted.
 */
const listActivity = asyncHandler(async (req, res) => {
  const { page, limit, action, customerId, from, to, search, sortBy, sortDir } = req.query;

  const query = {};
  if (action) query.action = action;
  if (customerId) query.userId = toObjectId(customerId);

  if (from || to) {
    query.createdAt = {};
    if (from) query.createdAt.$gte = from;
    if (to) query.createdAt.$lte = to;
  }

  if (search) {
    const safe = safeRegex(search);
    query.$or = [
      { customerName: { $regex: safe, $options: 'i' } },
      { customerPhone: { $regex: safe, $options: 'i' } },
      { customerEmail: { $regex: safe, $options: 'i' } },
      { ip: { $regex: safe, $options: 'i' } },
    ];
  }

  const sort = { [sortBy]: sortDir === 'asc' ? 1 : -1 };
  if (sortBy !== 'createdAt') sort.createdAt = -1;

  const [items, total, actionRows, platformRows] = await Promise.all([
    ActivityLog.find(query)
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit),

    ActivityLog.countDocuments(query),

    /**
     * The breakdowns follow the filter, unlike the Customers page's summary
     * strip. These are a description of the result set - "of the 412 rows you
     * are looking at, 300 are sign-ins" - rather than a standing total, and a
     * filtered table under unfiltered breakdowns would not add up.
     */
    ActivityLog.aggregate([
      { $match: query },
      { $group: { _id: '$action', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
    ]),

    ActivityLog.aggregate([
      { $match: query },
      { $group: { _id: '$platform', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
    ]),
  ]);

  return ok(
    res,
    {
      items: items.map((log) => log.toAdminJSON()),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
      breakdown: {
        byAction: actionRows.map((row) => ({ action: row._id, count: row.count })),
        byPlatform: platformRows.map((row) => ({
          platform: row._id || 'unknown',
          count: row.count,
        })),
      },
    },
    'OK'
  );
});

// --- GET /admin/activity/stats ----------------------------------------------

/**
 * The cards and the chart above the log table.
 *
 * `days` sets the chart's span and the "in this window" figures; the
 * today / 7-day / 30-day cards are fixed, because an operator comparing this
 * week to last does not want the card definitions moving with the chart.
 */
const activityStats = asyncHandler(async (req, res) => {
  const { days } = req.query;

  const todayStart = startOfToday();
  const windowStart = new Date(todayStart);
  windowStart.setDate(windowStart.getDate() - (days - 1));

  const tzOffset = timezoneOffsetString();

  const [customerRows, statusRows, loginRows, dailySignups, dailyActivity, latestActive] =
    await Promise.all([
      Customer.aggregate([
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            newToday: { $sum: { $cond: [{ $gte: ['$createdAt', todayStart] }, 1, 0] } },
            newInWindow: { $sum: { $cond: [{ $gte: ['$createdAt', windowStart] }, 1, 0] } },
            everLoggedIn: { $sum: { $cond: [{ $ifNull: ['$lastLoginAt', false] }, 1, 0] } },
            activeToday: { $sum: { $cond: [{ $gte: ['$lastLoginAt', todayStart] }, 1, 0] } },
            active7Days: { $sum: { $cond: [{ $gte: ['$lastLoginAt', daysAgo(7)] }, 1, 0] } },
            active30Days: { $sum: { $cond: [{ $gte: ['$lastLoginAt', daysAgo(30)] }, 1, 0] } },
            activeInWindow: { $sum: { $cond: [{ $gte: ['$lastLoginAt', windowStart] }, 1, 0] } },
            totalLogins: {
              $sum: {
                $max: [
                  { $ifNull: ['$loginCount', 0] },
                  { $cond: [{ $ifNull: ['$lastLoginAt', false] }, 1, 0] },
                ],
              },
            },
          },
        },
        { $project: { _id: 0 } },
      ]),

      Customer.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),

      // Sign-ins recorded in the log, which is where per-period counts live:
      // `loginCount` is a lifetime total and cannot be sliced by date.
      ActivityLog.aggregate([
        { $match: { action: ACTIVITY_ACTION.LOGIN } },
        {
          $group: {
            _id: null,
            today: { $sum: { $cond: [{ $gte: ['$createdAt', todayStart] }, 1, 0] } },
            inWindow: { $sum: { $cond: [{ $gte: ['$createdAt', windowStart] }, 1, 0] } },
            total: { $sum: 1 },
          },
        },
        { $project: { _id: 0 } },
      ]),

      Customer.aggregate([
        { $match: { createdAt: { $gte: windowStart } } },
        {
          $group: {
            _id: {
              $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: tzOffset },
            },
            count: { $sum: 1 },
          },
        },
      ]),

      /**
       * Per-day activity: total events, sign-ins, and *distinct* customers.
       *
       * The distinct count is what "active customers" means on a chart - one
       * customer who opened the app eight times is one active customer, not
       * eight - so the customer ids are collected into a set per day and
       * counted, rather than summed.
       */
      ActivityLog.aggregate([
        { $match: { createdAt: { $gte: windowStart } } },
        {
          $group: {
            _id: {
              $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: tzOffset },
            },
            events: { $sum: 1 },
            logins: {
              $sum: { $cond: [{ $eq: ['$action', ACTIVITY_ACTION.LOGIN] }, 1, 0] },
            },
            bookings: {
              $sum: { $cond: [{ $eq: ['$action', ACTIVITY_ACTION.BOOKING_CREATED] }, 1, 0] },
            },
            /**
             * Null for anything that is not a signed-in customer using the
             * app, and filtered out below. `$$REMOVE` would be the obvious
             * way to skip those, but it is only honoured inside a projection -
             * in an accumulator it is undefined behaviour - so the set is
             * built with an explicit null and cleaned afterwards.
             */
            activeCustomers: {
              $addToSet: {
                $cond: [
                  {
                    $and: [
                      { $in: ['$action', ACTIVE_USE_ACTIONS] },
                      { $ne: [{ $ifNull: ['$userId', null] }, null] },
                    ],
                  },
                  '$userId',
                  null,
                ],
              },
            },
          },
        },
        {
          $project: {
            events: 1,
            logins: 1,
            bookings: 1,
            activeCustomers: {
              $size: {
                $filter: {
                  input: '$activeCustomers',
                  cond: { $ne: ['$$this', null] },
                },
              },
            },
          },
        },
      ]),

      // The "who is active right now" strip: the ten most recent sign-ins.
      Customer.find({ lastLoginAt: { $ne: null } })
        .sort({ lastLoginAt: -1 })
        .limit(10)
        .select('fullName phone email status lastLoginAt loginCount createdAt')
        .lean(),
    ]);

  const customers = customerRows[0] || {};
  const logins = loginRows[0] || { today: 0, inWindow: 0, total: 0 };
  const byStatus = Object.fromEntries(statusRows.map((row) => [row._id, row.count]));

  const signupsByDay = new Map(dailySignups.map((row) => [row._id, row.count]));
  const activityByDay = new Map(dailyActivity.map((row) => [row._id, row]));

  const series = dayKeysBetween(windowStart, new Date()).map((key) => {
    const activity = activityByDay.get(key) || {};
    return {
      date: key,
      label: dayLabel(key),
      signups: signupsByDay.get(key) || 0,
      activeCustomers: activity.activeCustomers || 0,
      logins: activity.logins || 0,
      bookings: activity.bookings || 0,
      events: activity.events || 0,
    };
  });

  return ok(
    res,
    {
      window: {
        days,
        from: windowStart.toISOString(),
        to: new Date().toISOString(),
      },

      customers: {
        total: customers.total || 0,
        active: byStatus[CUSTOMER_STATUS.ACTIVE] || 0,
        suspended: byStatus[CUSTOMER_STATUS.SUSPENDED] || 0,
        deletionRequested: byStatus[CUSTOMER_STATUS.DELETION_REQUESTED] || 0,
        newToday: customers.newToday || 0,
        newInWindow: customers.newInWindow || 0,
      },

      /**
       * Usage, counted from `lastLoginAt`. `neverSignedIn` is registrations
       * that never became a session - the single most useful number on this
       * page, because it separates a signup problem from a retention one.
       */
      activeCustomers: {
        today: customers.activeToday || 0,
        last7Days: customers.active7Days || 0,
        last30Days: customers.active30Days || 0,
        inWindow: customers.activeInWindow || 0,
        everSignedIn: customers.everLoggedIn || 0,
        neverSignedIn: Math.max(0, (customers.total || 0) - (customers.everLoggedIn || 0)),
      },

      logins: {
        today: logins.today || 0,
        inWindow: logins.inWindow || 0,
        loggedEvents: logins.total || 0,
        // Lifetime total from the accounts themselves, which survives log pruning.
        lifetime: customers.totalLogins || 0,
      },

      series,

      recentlyActive: latestActive.map((customer) => ({
        id: customer._id.toString(),
        fullName: customer.fullName,
        phone: customer.phone || null,
        email: customer.email || null,
        status: customer.status,
        lastLoginAt: customer.lastLoginAt,
        loginCount: Math.max(customer.loginCount || 0, customer.lastLoginAt ? 1 : 0),
        registeredAt: customer.createdAt,
      })),
    },
    'OK'
  );
});

// --- GET /admin/users/audit -------------------------------------------------

/**
 * The admin audit trail: who did what in the panel.
 *
 * Mounted on the Admin Users router, so it inherits that router's super-admin
 * guard. An ordinary admin can see the customer activity log - that is
 * business data they work with - but not a record of their colleagues'
 * actions.
 */
const listAudit = asyncHandler(async (req, res) => {
  const { page, limit, action, adminId, from, to, search } = req.query;

  const query = {};
  if (action) query.action = action;
  if (adminId) query.adminId = toObjectId(adminId);

  if (from || to) {
    query.createdAt = {};
    if (from) query.createdAt.$gte = from;
    if (to) query.createdAt.$lte = to;
  }

  if (search) {
    const safe = safeRegex(search);
    query.$or = [
      { adminName: { $regex: safe, $options: 'i' } },
      { adminUsername: { $regex: safe, $options: 'i' } },
      { targetLabel: { $regex: safe, $options: 'i' } },
    ];
  }

  const todayStart = startOfToday();

  const [items, total, actionRows, loginRows, adminRows] = await Promise.all([
    AdminAuditLog.find(query)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),

    AdminAuditLog.countDocuments(query),

    AdminAuditLog.aggregate([
      { $match: query },
      { $group: { _id: '$action', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
    ]),

    // Admin sign-ins, which is the figure the Admin Users page labels as
    // "logins today" - separate from the filtered breakdown above it.
    AdminAuditLog.aggregate([
      { $match: { action: AUDIT_ACTION.ADMIN_LOGIN } },
      {
        $group: {
          _id: null,
          today: { $sum: { $cond: [{ $gte: ['$createdAt', todayStart] }, 1, 0] } },
          last7Days: { $sum: { $cond: [{ $gte: ['$createdAt', daysAgo(7)] }, 1, 0] } },
          total: { $sum: 1 },
        },
      },
      { $project: { _id: 0 } },
    ]),

    /**
     * Who the filter dropdown offers. Only admins that appear in the trail,
     * because an admin with no recorded action would be an option that can
     * only ever return an empty table.
     */
    AdminAuditLog.aggregate([
      { $match: { adminId: { $ne: null } } },
      {
        $group: {
          _id: '$adminId',
          name: { $last: '$adminName' },
          username: { $last: '$adminUsername' },
          actions: { $sum: 1 },
          lastActionAt: { $max: '$createdAt' },
        },
      },
      { $sort: { lastActionAt: -1 } },
      { $limit: 100 },
    ]),
  ]);

  const logins = loginRows[0] || { today: 0, last7Days: 0, total: 0 };

  return ok(
    res,
    {
      items: items.map((log) => log.toAdminJSON()),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
      breakdown: {
        byAction: actionRows.map((row) => ({ action: row._id, count: row.count })),
      },
      logins: {
        today: logins.today || 0,
        last7Days: logins.last7Days || 0,
        total: logins.total || 0,
      },
      admins: adminRows.map((row) => ({
        id: row._id.toString(),
        name: row.name || null,
        username: row.username || null,
        actions: row.actions,
        lastActionAt: row.lastActionAt,
      })),
    },
    'OK'
  );
});

// --- GET /admin/users/stats -------------------------------------------------

/**
 * The Admin Users summary strip: how many accounts there are, how many can
 * sign in, and how many cannot.
 *
 * "Inactive" is pending plus blocked - every account that exists but cannot
 * reach the panel - because that is the question an operator is asking when
 * they look for it. The two are also reported separately, since the action
 * they call for is different: a pending account needs a decision, a blocked
 * one has already had one.
 */
const adminUserStats = asyncHandler(async (req, res) => {
  const todayStart = startOfToday();

  const [rows, roleRows] = await Promise.all([
    Admin.aggregate([
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          pending: { $sum: { $cond: [{ $eq: ['$status', ADMIN_STATUS.PENDING] }, 1, 0] } },
          active: { $sum: { $cond: [{ $eq: ['$status', ADMIN_STATUS.ACTIVE] }, 1, 0] } },
          blocked: { $sum: { $cond: [{ $eq: ['$status', ADMIN_STATUS.BLOCKED] }, 1, 0] } },
          emailUnverified: { $sum: { $cond: [{ $eq: ['$isEmailVerified', false] }, 1, 0] } },
          withPhone: { $sum: { $cond: [{ $ifNull: ['$phone', false] }, 1, 0] } },
          everSignedIn: { $sum: { $cond: [{ $ifNull: ['$lastLoginAt', false] }, 1, 0] } },
          signedInToday: { $sum: { $cond: [{ $gte: ['$lastLoginAt', todayStart] }, 1, 0] } },
          signedIn7Days: { $sum: { $cond: [{ $gte: ['$lastLoginAt', daysAgo(7)] }, 1, 0] } },
          lockedOut: {
            $sum: { $cond: [{ $gt: [{ $ifNull: ['$lockUntil', new Date(0)] }, new Date()] }, 1, 0] },
          },
        },
      },
      { $project: { _id: 0 } },
    ]),

    Admin.aggregate([{ $group: { _id: '$role', count: { $sum: 1 } } }]),
  ]);

  const stats = rows[0] || {};
  const byRole = Object.fromEntries(roleRows.map((row) => [row._id, row.count]));

  return ok(
    res,
    {
      total: stats.total || 0,
      active: stats.active || 0,
      pending: stats.pending || 0,
      blocked: stats.blocked || 0,
      inactive: (stats.pending || 0) + (stats.blocked || 0),
      emailUnverified: stats.emailUnverified || 0,
      lockedOut: stats.lockedOut || 0,
      withPhone: stats.withPhone || 0,
      withoutPhone: Math.max(0, (stats.total || 0) - (stats.withPhone || 0)),
      everSignedIn: stats.everSignedIn || 0,
      neverSignedIn: Math.max(0, (stats.total || 0) - (stats.everSignedIn || 0)),
      signedInToday: stats.signedInToday || 0,
      signedIn7Days: stats.signedIn7Days || 0,
      byRole: {
        superAdmin: byRole.super_admin || 0,
        admin: byRole.admin || 0,
      },
    },
    'OK'
  );
});

module.exports = {
  listActivity,
  activityStats,
  listAudit,
  adminUserStats,
};
