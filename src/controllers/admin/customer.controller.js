'use strict';

const ActivityLog = require('../../models/ActivityLog');
const Booking = require('../../models/Booking');
const Customer = require('../../models/Customer');
const ApiError = require('../../utils/ApiError');
const asyncHandler = require('../../utils/asyncHandler');
const logger = require('../../config/logger');
const { ok } = require('../../utils/ApiResponse');
const { startOfToday, daysAgo, safeRegex } = require('../../utils/adminQuery');
const activityLog = require('../../services/activityLog.service');
const tokenService = require('../../services/token.service');
const { AUDIT_ACTION } = require('../../constants/admin');
const { BOOKING_STATUS, CUSTOMER_STATUS, PAYMENT_STATUS } = require('../../constants/domain');

/**
 * The Customers page: everyone who has registered in the mobile app, what they
 * have booked, and whether they are still using it.
 *
 * Two ideas of "active", kept apart on purpose
 * -------------------------------------------
 * `status` is an administrative fact - active, suspended, or deletion
 * requested - and it is what blocking an account changes. "Recently active" is
 * a usage fact, derived from `lastLoginAt`. A blocked account can still be
 * recently active, and an account that signed up a year ago and never came
 * back is still `status: 'active'`. Reporting one as the other would be the
 * easiest way to make this page lie, so both travel in every response and the
 * frontend labels them separately.
 *
 * Booking figures come from a second aggregation over the page's customer ids
 * rather than a `$lookup` inside the customer query. The bookings collection
 * is indexed on `{ customerId, createdAt }`, so twenty targeted groupings are
 * cheaper than a join across the whole collection, and the customer list stays
 * able to use its own indexes for the sort and the page.
 */

/** Revenue uses the recorded final fare, falling back to the estimate. */
const FARE_EXPR = {
  $ifNull: ['$finalFare', { $ifNull: ['$estimatedFare', 0] }],
};

/**
 * Booking totals per customer, for the ids on the current page.
 *
 * Spend counts completed bookings only, on the same basis as the dashboard's
 * revenue: a pending or cancelled booking is not money the business took, and
 * a "total spend" column that included them would not reconcile with any other
 * figure in the panel.
 */
async function bookingStatsFor(customerIds) {
  if (!customerIds.length) return new Map();

  const rows = await Booking.aggregate([
    { $match: { customerId: { $in: customerIds } } },
    {
      $group: {
        _id: '$customerId',
        total: { $sum: 1 },
        completed: {
          $sum: { $cond: [{ $eq: ['$bookingStatus', BOOKING_STATUS.COMPLETED] }, 1, 0] },
        },
        cancelled: {
          $sum: { $cond: [{ $eq: ['$bookingStatus', BOOKING_STATUS.CANCELLED] }, 1, 0] },
        },
        pending: {
          $sum: { $cond: [{ $eq: ['$bookingStatus', BOOKING_STATUS.PENDING] }, 1, 0] },
        },
        totalSpend: {
          $sum: {
            $cond: [{ $eq: ['$bookingStatus', BOOKING_STATUS.COMPLETED] }, FARE_EXPR, 0],
          },
        },
        outstanding: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $eq: ['$bookingStatus', BOOKING_STATUS.COMPLETED] },
                  { $ne: ['$paymentStatus', PAYMENT_STATUS.PAID] },
                ],
              },
              FARE_EXPR,
              0,
            ],
          },
        },
        lastBookingAt: { $max: '$createdAt' },
      },
    },
  ]);

  return new Map(
    rows.map((row) => [
      row._id.toString(),
      {
        total: row.total,
        completed: row.completed,
        cancelled: row.cancelled,
        pending: row.pending,
        totalSpend: Math.round(row.totalSpend || 0),
        outstanding: Math.round(row.outstanding || 0),
        lastBookingAt: row.lastBookingAt || null,
      },
    ])
  );
}

const NO_BOOKINGS = {
  total: 0,
  completed: 0,
  cancelled: 0,
  pending: 0,
  totalSpend: 0,
  outstanding: 0,
  lastBookingAt: null,
};

/**
 * The shape the admin panel's tables render.
 *
 * Deliberately not `toPublicJSON()`: that is the mobile client's view of its
 * own account and carries saved addresses and notification preferences, while
 * this is an operator's view of someone else's and carries the registration
 * date, the sign-in history and the booking totals instead.
 */
function toAdminRow(customer, bookings = NO_BOOKINGS) {
  const lastLoginAt = customer.lastLoginAt || null;

  return {
    id: customer._id.toString(),
    fullName: customer.fullName,
    phone: customer.phone || null,
    email: customer.email || null,
    phoneVerified: Boolean(customer.phoneVerified),
    emailVerified: Boolean(customer.emailVerified),
    status: customer.status,
    /**
     * `hasPassword` is deliberately absent here. `passwordHash` is
     * `select: false`, so the list query cannot see it, and reporting
     * `Boolean(undefined)` would tell every caller that nobody has a password.
     * The detail endpoint selects the hash and adds the field itself.
     */
    savedAddressCount: (customer.savedAddresses || []).length,

    registeredAt: customer.createdAt,
    updatedAt: customer.updatedAt,
    lastLoginAt,
    /**
     * `loginCount` is the counter on the account, but an older row written
     * before the counter existed can have a `lastLoginAt` and a zero count.
     * Reporting 0 logins beside "last signed in yesterday" would read as a
     * bug, so a known sign-in floors the figure at one - the same correction
     * the dashboard's total applies.
     */
    loginCount: Math.max(customer.loginCount || 0, lastLoginAt ? 1 : 0),
    hasSignedIn: Boolean(lastLoginAt),

    deletionRequestedAt: customer.deletionRequestedAt || null,
    deletionReason: customer.deletionReason || null,

    bookings,
  };
}

// --- GET /admin/customers ---------------------------------------------------

const listCustomers = asyncHandler(async (req, res) => {
  const { page, limit, status, search, activeWithin, neverLoggedIn, from, to, sortBy, sortDir } =
    req.query;

  const query = {};
  if (status) query.status = status;

  if (search) {
    const safe = safeRegex(search);
    query.$or = [
      { fullName: { $regex: safe, $options: 'i' } },
      { phone: { $regex: safe, $options: 'i' } },
      { email: { $regex: safe, $options: 'i' } },
    ];
  }

  // Registration date range.
  if (from || to) {
    query.createdAt = {};
    if (from) query.createdAt.$gte = from;
    if (to) query.createdAt.$lte = to;
  }

  /**
   * `activeWithin` and `neverLoggedIn` are opposites, and asking for both is a
   * contradiction rather than an empty result worth computing. Rejecting it
   * tells the caller which filter to drop.
   */
  if (activeWithin && neverLoggedIn) {
    throw ApiError.badRequest(
      'A customer cannot both have signed in recently and never have signed in. Drop one of these filters.',
      'CONTRADICTORY_FILTERS'
    );
  }

  if (activeWithin) query.lastLoginAt = { $gte: daysAgo(activeWithin) };
  if (neverLoggedIn) query.lastLoginAt = { $in: [null] };

  const todayStart = startOfToday();
  const sort = { [sortBy]: sortDir === 'asc' ? 1 : -1 };

  // A stable tiebreaker: without one, two customers sharing a sort value can
  // swap places between pages and a row is seen twice or not at all.
  if (sortBy !== 'createdAt') sort._id = -1;

  const [customers, total, statusRows, usageRows] = await Promise.all([
    Customer.find(query)
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit)
      .lean({ virtuals: false }),

    Customer.countDocuments(query),

    /**
     * The summary strip counts *all* customers, not the filtered page: it is
     * the answer to "how many customers do we have", and a strip that moved
     * with the filter would only be reporting the filter back at the reader.
     */
    Customer.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),

    Customer.aggregate([
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          newToday: { $sum: { $cond: [{ $gte: ['$createdAt', todayStart] }, 1, 0] } },
          new7Days: { $sum: { $cond: [{ $gte: ['$createdAt', daysAgo(7)] }, 1, 0] } },
          new30Days: { $sum: { $cond: [{ $gte: ['$createdAt', daysAgo(30)] }, 1, 0] } },
          everLoggedIn: { $sum: { $cond: [{ $ifNull: ['$lastLoginAt', false] }, 1, 0] } },
          activeToday: { $sum: { $cond: [{ $gte: ['$lastLoginAt', todayStart] }, 1, 0] } },
          active7Days: { $sum: { $cond: [{ $gte: ['$lastLoginAt', daysAgo(7)] }, 1, 0] } },
          active30Days: { $sum: { $cond: [{ $gte: ['$lastLoginAt', daysAgo(30)] }, 1, 0] } },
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
  ]);

  const bookings = await bookingStatsFor(customers.map((c) => c._id));

  const byStatus = Object.fromEntries(statusRows.map((row) => [row._id, row.count]));
  const usage = usageRows[0] || {};

  return ok(
    res,
    {
      items: customers.map((customer) =>
        toAdminRow(customer, bookings.get(customer._id.toString()) || NO_BOOKINGS)
      ),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
      counts: {
        total: usage.total || 0,
        active: byStatus[CUSTOMER_STATUS.ACTIVE] || 0,
        suspended: byStatus[CUSTOMER_STATUS.SUSPENDED] || 0,
        deletionRequested: byStatus[CUSTOMER_STATUS.DELETION_REQUESTED] || 0,

        newToday: usage.newToday || 0,
        new7Days: usage.new7Days || 0,
        new30Days: usage.new30Days || 0,

        everLoggedIn: usage.everLoggedIn || 0,
        neverLoggedIn: Math.max(0, (usage.total || 0) - (usage.everLoggedIn || 0)),
        activeToday: usage.activeToday || 0,
        active7Days: usage.active7Days || 0,
        active30Days: usage.active30Days || 0,
        totalLogins: usage.totalLogins || 0,

        // What this particular request matched, so the table can say so.
        matching: total,
      },
    },
    'OK'
  );
});

// --- GET /admin/customers/:customerId ---------------------------------------

/**
 * Everything about one customer: the account, its booking history and its
 * recent activity, in one request so the detail panel opens filled rather than
 * in three stages.
 */
const getCustomer = asyncHandler(async (req, res) => {
  const customer = await Customer.findById(req.params.customerId).select('+passwordHash');
  if (!customer) {
    throw ApiError.notFound('No such customer.', 'CUSTOMER_NOT_FOUND');
  }

  const [bookings, recentBookings, logs, logCounts] = await Promise.all([
    bookingStatsFor([customer._id]),
    Booking.find({ customerId: customer._id }).sort({ createdAt: -1 }).limit(10),
    ActivityLog.find({ userId: customer._id }).sort({ createdAt: -1 }).limit(25),
    ActivityLog.aggregate([
      { $match: { userId: customer._id } },
      { $group: { _id: '$action', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
    ]),
  ]);

  const row = toAdminRow(customer, bookings.get(customer._id.toString()) || NO_BOOKINGS);

  return ok(
    res,
    {
      customer: {
        ...row,
        // Known here, and only here: this query asked for the hash.
        hasPassword: Boolean(customer.passwordHash),
        // The operator view adds what the list omits for width.
        savedAddresses: (customer.savedAddresses || []).map((address) => ({
          id: address._id.toString(),
          label: address.label,
          address: address.address,
          latitude: address.latitude,
          longitude: address.longitude,
        })),
        notificationPrefs: {
          push: customer.notificationPrefs?.push ?? true,
          email: customer.notificationPrefs?.email ?? true,
          sms: customer.notificationPrefs?.sms ?? true,
          promotions: customer.notificationPrefs?.promotions ?? false,
        },
      },
      recentBookings: recentBookings.map((booking) => ({
        id: booking._id.toString(),
        bookingCode: booking.bookingCode,
        bookingStatus: booking.bookingStatus,
        paymentStatus: booking.paymentStatus,
        fare: booking.finalFare ?? booking.estimatedFare ?? 0,
        currencySymbol: booking.fareBreakdown?.currencySymbol || '₹',
        createdAt: booking.createdAt,
      })),
      activity: {
        total: logCounts.reduce((sum, row2) => sum + row2.count, 0),
        byAction: logCounts.map((row2) => ({ action: row2._id, count: row2.count })),
        items: logs.map((log) => log.toAdminJSON()),
      },
    },
    'OK'
  );
});

// --- GET /admin/customers/:customerId/activity ------------------------------

/** One customer's log, paged separately from the detail payload. */
const getCustomerActivity = asyncHandler(async (req, res) => {
  const exists = await Customer.exists({ _id: req.params.customerId });
  if (!exists) {
    throw ApiError.notFound('No such customer.', 'CUSTOMER_NOT_FOUND');
  }

  const logs = await ActivityLog.find({ userId: req.params.customerId })
    .sort({ createdAt: -1 })
    .limit(req.query.limit);

  return ok(res, { items: logs.map((log) => log.toAdminJSON()) }, 'OK');
});

// --- PATCH /admin/customers/:customerId/status ------------------------------

/**
 * Block or unblock a customer account.
 *
 * Blocking bumps `tokenVersion` and deletes the account's refresh tokens, so
 * the app stops working on its next request rather than at the end of the
 * current access token's life. Without both, a blocked customer could keep
 * booking for another fifteen minutes, and could refresh their way to a new
 * token after that.
 *
 * A customer who has asked for deletion is not silently reactivated: their
 * request is cleared only when an operator explicitly sets them active again,
 * which is recorded in the audit trail.
 */
const updateCustomerStatus = asyncHandler(async (req, res) => {
  const { status, reason } = req.body;

  const customer = await Customer.findById(req.params.customerId);
  if (!customer) {
    throw ApiError.notFound('No such customer.', 'CUSTOMER_NOT_FOUND');
  }

  if (customer.status === status) {
    throw ApiError.conflict(
      status === CUSTOMER_STATUS.SUSPENDED
        ? 'That customer is already blocked.'
        : 'That customer is already active.',
      'CUSTOMER_STATUS_UNCHANGED'
    );
  }

  const previous = customer.status;
  customer.status = status;

  if (status === CUSTOMER_STATUS.SUSPENDED) {
    customer.tokenVersion = (customer.tokenVersion || 0) + 1;
  } else {
    // Reactivating withdraws a pending deletion request along with it.
    customer.deletionRequestedAt = undefined;
    customer.deletionReason = undefined;
  }

  await customer.save();

  if (status === CUSTOMER_STATUS.SUSPENDED) {
    /**
     * Best-effort, and deliberately after the save: the bumped `tokenVersion`
     * is what actually locks the account, so a failure here leaves the block
     * in force rather than half-applied. Revoking the stored refresh tokens as
     * well is what stops the app quietly minting a new access token.
     */
    await tokenService
      .revokeAllForCustomer(customer._id)
      .catch((err) =>
        logger.warn(`Could not revoke refresh tokens for ${customer._id}: ${err.message}`)
      );
  }

  void activityLog.recordAudit({
    action:
      status === CUSTOMER_STATUS.SUSPENDED
        ? AUDIT_ACTION.CUSTOMER_BLOCKED
        : AUDIT_ACTION.CUSTOMER_UNBLOCKED,
    admin: req.admin,
    req,
    targetType: 'customer',
    targetId: customer._id,
    targetLabel: customer.fullName || customer.phone || customer.email,
    changes: {
      status: { from: previous, to: status },
      ...(reason ? { reason } : {}),
    },
  });

  logger.info(
    `Customer ${customer._id}: status ${previous} -> ${status} by ${req.admin.username}`
  );

  const bookings = await bookingStatsFor([customer._id]);

  return ok(
    res,
    { customer: toAdminRow(customer, bookings.get(customer._id.toString()) || NO_BOOKINGS) },
    status === CUSTOMER_STATUS.SUSPENDED
      ? `${customer.fullName} has been blocked and signed out.`
      : `${customer.fullName} can use the app again.`
  );
});

module.exports = {
  listCustomers,
  getCustomer,
  getCustomerActivity,
  updateCustomerStatus,
};
