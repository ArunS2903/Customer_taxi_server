'use strict';

const Booking = require('../../models/Booking');
const Customer = require('../../models/Customer');
const Driver = require('../../models/Driver');
const Vehicle = require('../../models/Vehicle');
const VehicleType = require('../../models/VehicleType');
const asyncHandler = require('../../utils/asyncHandler');
const { ok } = require('../../utils/ApiResponse');
const {
  BOOKING_STATUS,
  CUSTOMER_STATUS,
  PAYMENT_STATUS,
  TERMINAL_STATUSES,
  UNSETTLED_PAYMENT_STATUSES,
} = require('../../constants/domain');

/**
 * GET /admin/dashboard/summary
 *
 * The headline cards - revenue, bookings, the fleet by availability, the
 * driver roster and customers - plus the recent-bookings list.
 *
 * Revenue counts COMPLETED bookings only, and uses `finalFare` where the trip
 * recorded one, falling back to `estimatedFare`. That matters: a pending or
 * cancelled booking is not money, and summing estimates across every status
 * would report revenue the business never took.
 *
 * Every figure is produced by an aggregation rather than by loading documents
 * and reducing in Node, so the numbers stay cheap as the collections grow.
 */

/** Midnight today, in the server's timezone - the same basis the API logs use. */
function startOfToday() {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  return date;
}

const summary = asyncHandler(async (req, res) => {
  const todayStart = startOfToday();

  const monthStart = new Date(todayStart);
  monthStart.setDate(1);

  // Rolling windows for the activity figures, as distinct from `monthStart`
  // above, which is the calendar month the revenue card reports on.
  const weekStart = new Date(todayStart.getTime() - 7 * 24 * 60 * 60 * 1000);
  const monthWindowStart = new Date(todayStart.getTime() - 30 * 24 * 60 * 60 * 1000);

  const [
    revenueRows,
    bookingTotals,
    bookingsToday,
    statusRows,
    customerTotal,
    customersToday,
    customerLoginRows,
    activeVehicleTypes,
    fleetCounts,
    driverCounts,
    paymentRows,
    recentBookings,
  ] = await Promise.all([
    // Completed-only revenue, all time and this month.
    Booking.aggregate([
      { $match: { bookingStatus: BOOKING_STATUS.COMPLETED } },
      {
        $group: {
          _id: null,
          total: { $sum: { $ifNull: ['$finalFare', '$estimatedFare'] } },
          count: { $sum: 1 },
          thisMonth: {
            $sum: {
              $cond: [
                { $gte: ['$createdAt', monthStart] },
                { $ifNull: ['$finalFare', '$estimatedFare'] },
                0,
              ],
            },
          },
        },
      },
    ]),

    Booking.countDocuments({}),
    Booking.countDocuments({ createdAt: { $gte: todayStart } }),

    // One row per status, for the small breakdown under the bookings card.
    Booking.aggregate([{ $group: { _id: '$bookingStatus', count: { $sum: 1 } } }]),

    Customer.countDocuments({}),
    Customer.countDocuments({ createdAt: { $gte: todayStart } }),

    /**
     * The login figures, in one pass over the customers collection.
     *
     * Counted from `lastLoginAt` and `loginCount` on the customer rather than
     * from the activity log, because the log is best-effort and prunable while
     * these numbers are reported as fact. Registration counts as a login - it
     * signs the customer straight in - so `everLoggedIn` is never lower than it
     * should be for an account that has only ever been used once.
     *
     * "Active" is a 30-day window. Anything shorter makes the number swing on
     * a quiet weekend; anything longer stops distinguishing a live customer
     * from a lapsed one.
     */
    Customer.aggregate([
      {
        $group: {
          _id: null,
          everLoggedIn: { $sum: { $cond: [{ $ifNull: ['$lastLoginAt', false] }, 1, 0] } },
          loggedInToday: {
            $sum: { $cond: [{ $gte: ['$lastLoginAt', todayStart] }, 1, 0] },
          },
          activeLast7Days: {
            $sum: { $cond: [{ $gte: ['$lastLoginAt', weekStart] }, 1, 0] },
          },
          activeLast30Days: {
            $sum: { $cond: [{ $gte: ['$lastLoginAt', monthWindowStart] }, 1, 0] },
          },
          /**
           * Sign-ins, not people.
           *
           * `loginCount` was added after this collection had customers in it,
           * so an account that signed in before it existed has no counter -
           * only a `lastLoginAt`. Summing the raw field would report fewer
           * total sign-ins than there are customers who have signed in, which
           * reads as a bug rather than as missing history. A customer with a
           * `lastLoginAt` and no counter is therefore counted as one.
           */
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

    VehicleType.countDocuments({ isActive: true }),

    /**
     * The fleet and roster splits. Both are model statics rather than
     * aggregations written out here, because the vehicle list page needs the
     * same vehicle figures and two aggregations that were meant to agree are
     * two aggregations that will one day disagree.
     */
    Vehicle.availabilityCounts(),
    Driver.statusCounts(),

    /**
     * The payment queue, as a count and a sum.
     *
     * Separate from the revenue figure above, which it would be easy to mistake
     * it for. Revenue counts *completed bookings*; this counts *verified money*
     * and what is still outstanding. A completed hire whose cash was never
     * handed over appears in the first and not the second, and the gap between
     * them is exactly what an operator wants to notice.
     */
    Booking.aggregate([
      {
        $group: {
          _id: null,
          awaitingVerification: {
            $sum: {
              $cond: [{ $eq: ['$paymentStatus', PAYMENT_STATUS.AWAITING_VERIFICATION] }, 1, 0],
            },
          },
          collected: {
            $sum: {
              $cond: [
                { $eq: ['$paymentStatus', PAYMENT_STATUS.PAID] },
                { $ifNull: ['$payment.amount', '$estimatedFare'] },
                0,
              ],
            },
          },
          outstanding: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $in: ['$paymentStatus', UNSETTLED_PAYMENT_STATUSES] },
                    { $not: [{ $in: ['$bookingStatus', TERMINAL_STATUSES] }] },
                  ],
                },
                { $ifNull: ['$payment.amount', '$estimatedFare'] },
                0,
              ],
            },
          },
        },
      },
      { $project: { _id: 0 } },
    ]),

    Booking.find({}).sort({ createdAt: -1 }).limit(8),
  ]);

  const revenue = revenueRows[0] || { total: 0, count: 0, thisMonth: 0 };
  const paymentTotals = paymentRows[0] || {
    awaitingVerification: 0,
    collected: 0,
    outstanding: 0,
  };

  const byStatus = Object.fromEntries(statusRows.map((row) => [row._id, row.count]));
  const customerLogins = customerLoginRows[0] || {
    everLoggedIn: 0,
    loggedInToday: 0,
    activeLast7Days: 0,
    activeLast30Days: 0,
    totalLogins: 0,
  };

  return ok(
    res,
    {
      revenue: {
        // Whole currency units, matching how fare.service.js rounds a fare.
        total: Math.round(revenue.total || 0),
        thisMonth: Math.round(revenue.thisMonth || 0),
        completedBookings: revenue.count || 0,
        // The symbol the fares were priced in; the breakdown carries its own.
        currencySymbol: recentBookings[0]?.fareBreakdown?.currencySymbol || '₹',
        basis: 'Completed bookings only',
      },

      bookings: {
        total: bookingTotals,
        today: bookingsToday,
        byStatus,
        pending: byStatus[BOOKING_STATUS.PENDING] || 0,
        active:
          (byStatus[BOOKING_STATUS.DRIVER_ASSIGNED] || 0) +
          (byStatus[BOOKING_STATUS.DRIVER_ARRIVED] || 0) +
          (byStatus[BOOKING_STATUS.IN_PROGRESS] || 0),
        completed: byStatus[BOOKING_STATUS.COMPLETED] || 0,
        cancelled: byStatus[BOOKING_STATUS.CANCELLED] || 0,
      },

      /**
       * Customers, split three ways because the three answer different
       * questions: how many accounts exist, how many have ever been used, and
       * how many are being used now. The gap between the first two is the
       * registration funnel; the gap between the second and third is churn.
       */
      customers: {
        total: customerTotal,
        today: customersToday,
        registered: customerTotal,
        everLoggedIn: customerLogins.everLoggedIn || 0,
        neverLoggedIn: Math.max(0, customerTotal - (customerLogins.everLoggedIn || 0)),
        loggedInToday: customerLogins.loggedInToday || 0,
        activeLast7Days: customerLogins.activeLast7Days || 0,
        activeLast30Days: customerLogins.activeLast30Days || 0,
        // Sign-ins, not people: one customer on three devices is three.
        totalLogins: customerLogins.totalLogins || 0,
        activeBasis: 'Signed in within the last 30 days',
      },

      /**
       * The fleet, counted by availability. `activeCategories` is kept as it
       * was - it answers a different question (how many bookable categories
       * exist) and the panel still shows it, so removing it would break a
       * card that is not being changed.
       */
      vehicles: {
        total: fleetCounts.total,
        available: fleetCounts.available,
        booked: fleetCounts.booked,
        underMaintenance: fleetCounts.underMaintenance,
        // The subset a customer could actually book right now.
        availableInApp: fleetCounts.availableInApp,
        hiddenFromApp: fleetCounts.hiddenFromApp,
        activeCategories: activeVehicleTypes,
      },

      /**
       * Money, as opposed to the revenue card above.
       *
       * `collected` counts verified payments; `revenue.total` counts completed
       * bookings. They are different questions and will differ - a completed
       * hire whose cash was never handed over is in one and not the other, and
       * that gap is what `outstanding` makes visible.
       */
      payments: {
        awaitingVerification: paymentTotals.awaitingVerification || 0,
        collected: Math.round(paymentTotals.collected || 0),
        outstanding: Math.round(paymentTotals.outstanding || 0),
        basis: 'Collected counts verified payments only',
      },

      drivers: {
        total: driverCounts.total,
        active: driverCounts.active,
        available: driverCounts.available,
        onTrip: driverCounts.onTrip,
        offDuty: driverCounts.offDuty,
        suspended: driverCounts.suspended,
        withVehicle: driverCounts.withVehicle,
      },

      recentBookings: recentBookings.map((booking) => booking.toListJSON()),
    },
    'OK'
  );
});

module.exports = { summary };
