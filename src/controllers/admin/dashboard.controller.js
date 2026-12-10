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
  PAYMENT_STATUS,
  TERMINAL_STATUSES,
  UNSETTLED_PAYMENT_STATUSES,
} = require('../../constants/domain');

/**
 * GET /admin/dashboard/summary & GET /admin/dashboard/report
 *
 * Revenue counts COMPLETED bookings only, and uses `finalFare` where the trip
 * recorded one, falling back to `estimatedFare`. That matters: a pending or
 * cancelled booking is not money, and summing estimates across every status
 * would report revenue the business never took.
 *
 * Both endpoints share the same date-filter resolver and MongoDB aggregation
 * helpers so the numbers on the dashboard cards, the on-screen breakdown, and
 * exported PDF/Excel reports always match.
 */

const MONTH_FORMAT = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric' });
const SHORT_MONTH_FORMAT = new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric' });
const SHORT_DAY_FORMAT = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
const DAY_FORMAT = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
});

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function endOfToday() {
  const date = new Date();
  date.setHours(23, 59, 59, 999);
  return date;
}

function computeGrowthPercent(current, previous) {
  const cur = Number(current || 0);
  const prev = Number(previous || 0);
  if (prev === 0 && cur === 0) {
    return { percent: 0, direction: 'flat', isNew: false };
  }
  if (prev === 0 && cur > 0) {
    return { percent: 100, direction: 'up', isNew: true };
  }
  const percent = Number((((cur - prev) / prev) * 100).toFixed(1));
  return {
    percent,
    direction: percent > 0 ? 'up' : percent < 0 ? 'down' : 'flat',
    isNew: false,
  };
}

/** Midnight today, in the server's timezone - the same basis the API logs use. */
function startOfToday() {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  return date;
}

/** Formats local timezone offset as "+HH:MM" / "-HH:MM" for MongoDB $dateToString. */
function localTimezoneOffsetString(referenceDate = new Date()) {
  const offsetMinutes = -referenceDate.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const hours = String(Math.floor(abs / 60)).padStart(2, '0');
  const minutes = String(abs % 60).padStart(2, '0');
  return `${sign}${hours}:${minutes}`;
}

function formatYmd(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatYm(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function parseYmd(ymd, endOfDay = false) {
  const [y, m, d] = ymd.split('-').map(Number);
  return endOfDay ? new Date(y, m - 1, d, 23, 59, 59, 999) : new Date(y, m - 1, d, 0, 0, 0, 0);
}

function formatShortDayLabel(ymd) {
  return SHORT_DAY_FORMAT.format(parseYmd(ymd));
}

function formatDayLabel(ymd) {
  return DAY_FORMAT.format(parseYmd(ymd));
}

function formatMonthLabel(ym) {
  const [y, m] = ym.split('-').map(Number);
  return SHORT_MONTH_FORMAT.format(new Date(y, m - 1, 1));
}

/**
 * Resolves a revenue-trend range (`7d`, `30d`, `90d`, `12m`) or custom filter
 * (`mode=monthly|date`) into concrete bounds, granularity, and the immediately
 * preceding comparison period of equal span.
 */
function resolveTrendRange(query = {}) {
  const explicitRange = ['7d', '30d', '90d', '12m'].includes(query.range) ? query.range : null;

  if (!explicitRange && (query.mode === 'monthly' || query.mode === 'date')) {
    const filter = resolveDateFilter(query);
    if (filter.mode === 'monthly') {
      const [y, m] = filter.month.split('-').map(Number);
      const prevStart = new Date(y, m - 2, 1, 0, 0, 0, 0);
      const prevEnd = new Date(y, m - 1, 0, 23, 59, 59, 999);
      return {
        rangeKey: 'custom',
        granularity: 'daily',
        label: filter.label,
        comparisonLabel: `vs ${MONTH_FORMAT.format(prevStart)}`,
        startDate: filter.startDate,
        endDate: filter.endDate,
        prevStartDate: prevStart,
        prevEndDate: prevEnd,
      };
    }

    if (filter.mode === 'date' && (filter.startDate || filter.endDate)) {
      const end = filter.endDate || endOfToday();
      const start =
        filter.startDate ||
        new Date(end.getFullYear(), end.getMonth(), end.getDate() - 29, 0, 0, 0, 0);
      const spanDays = Math.max(
        1,
        Math.round((new Date(end.getFullYear(), end.getMonth(), end.getDate()) - new Date(start.getFullYear(), start.getMonth(), start.getDate())) / MS_PER_DAY) + 1
      );
      const granularity = spanDays > 120 ? 'monthly' : 'daily';
      const prevEnd = new Date(start.getTime() - 1);
      const prevStart = new Date(
        start.getFullYear(),
        start.getMonth(),
        start.getDate() - spanDays,
        0,
        0,
        0,
        0
      );
      return {
        rangeKey: 'custom',
        granularity,
        label: filter.label,
        comparisonLabel: `vs prior ${spanDays} day${spanDays === 1 ? '' : 's'}`,
        startDate: start,
        endDate: end,
        prevStartDate: prevStart,
        prevEndDate: prevEnd,
      };
    }
  }

  const rangeKey = explicitRange || '30d';
  const today = startOfToday();
  const todayEnd = endOfToday();

  if (rangeKey === '12m') {
    const startDate = new Date(today.getFullYear(), today.getMonth() - 11, 1, 0, 0, 0, 0);
    const endDate = new Date(today.getFullYear(), today.getMonth() + 1, 0, 23, 59, 59, 999);
    const prevStartDate = new Date(startDate.getFullYear(), startDate.getMonth() - 12, 1, 0, 0, 0, 0);
    const prevEndDate = new Date(startDate.getTime() - 1);
    return {
      rangeKey,
      granularity: 'monthly',
      label: 'Last 12 months',
      comparisonLabel: 'vs prior 12 months',
      startDate,
      endDate,
      prevStartDate,
      prevEndDate,
    };
  }

  const days = rangeKey === '7d' ? 7 : rangeKey === '90d' ? 90 : 30;
  const startDate = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (days - 1), 0, 0, 0, 0);
  const prevEndDate = new Date(startDate.getTime() - 1);
  const prevStartDate = new Date(
    startDate.getFullYear(),
    startDate.getMonth(),
    startDate.getDate() - days,
    0,
    0,
    0,
    0
  );

  return {
    rangeKey,
    granularity: 'daily',
    label: rangeKey === '90d' ? 'Last 3 months' : rangeKey === '7d' ? 'Last 7 days' : 'Last 30 days',
    comparisonLabel: `vs prior ${days} days`,
    startDate,
    endDate: todayEnd,
    prevStartDate,
    prevEndDate,
  };
}

/**
 * Fills every calendar day or month in [startDate, endDate] so zero-revenue days
 * produce visible dips in the trend graph rather than disappearing.
 */
function buildContinuousTrendSeries({
  buckets = [],
  startDate,
  endDate,
  granularity = 'daily',
  previousPeriodRevenue = 0,
  rangeKey = '30d',
  label = 'Last 30 days',
  comparisonLabel = 'vs prior 30 days',
}) {
  const bucketMap = new Map(buckets.map((row) => [row._id, row]));
  const rawPoints = [];

  if (granularity === 'monthly') {
    const cursor = new Date(startDate.getFullYear(), startDate.getMonth(), 1);
    const limit = new Date(endDate.getFullYear(), endDate.getMonth(), 1);
    let safety = 0;
    while (cursor <= limit && safety < 60) {
      const key = formatYm(cursor);
      const row = bucketMap.get(key);
      rawPoints.push({
        key,
        label: formatMonthLabel(key),
        fullLabel: MONTH_FORMAT.format(cursor),
        revenue: Math.round(row?.revenue || 0),
        collected: Math.round(row?.collected || 0),
        totalBookings: row?.totalBookings || 0,
        completedBookings: row?.completedBookings || 0,
        cancelledBookings: row?.cancelledBookings || 0,
      });
      cursor.setMonth(cursor.getMonth() + 1);
      safety += 1;
    }
  } else {
    const cursor = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate());
    const limit = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate());
    let safety = 0;
    while (cursor <= limit && safety < 400) {
      const key = formatYmd(cursor);
      const row = bucketMap.get(key);
      rawPoints.push({
        key,
        label: formatShortDayLabel(key),
        fullLabel: formatDayLabel(key),
        revenue: Math.round(row?.revenue || 0),
        collected: Math.round(row?.collected || 0),
        totalBookings: row?.totalBookings || 0,
        completedBookings: row?.completedBookings || 0,
        cancelledBookings: row?.cancelledBookings || 0,
      });
      cursor.setDate(cursor.getDate() + 1);
      safety += 1;
    }
  }

  let totalRevenue = 0;
  let totalCollected = 0;
  let totalBookings = 0;
  let completedBookings = 0;
  let upPeriods = 0;
  let downPeriods = 0;
  let peakPoint = null;
  let lowPoint = null;

  const series = rawPoints.map((point, index) => {
    totalRevenue += point.revenue;
    totalCollected += point.collected;
    totalBookings += point.totalBookings;
    completedBookings += point.completedBookings;

    let changeFromPrev = 0;
    let changePercent = null;
    let movement = 'flat';

    if (index > 0) {
      const prev = rawPoints[index - 1];
      changeFromPrev = point.revenue - prev.revenue;
      if (changeFromPrev > 0) {
        upPeriods += 1;
        movement = 'up';
      } else if (changeFromPrev < 0) {
        downPeriods += 1;
        movement = 'down';
      }
      changePercent = computeGrowthPercent(point.revenue, prev.revenue);
    }

    if (!peakPoint || point.revenue > peakPoint.revenue) {
      peakPoint = { key: point.key, label: point.label, fullLabel: point.fullLabel, revenue: point.revenue };
    }
    if (!lowPoint || point.revenue < lowPoint.revenue) {
      lowPoint = { key: point.key, label: point.label, fullLabel: point.fullLabel, revenue: point.revenue };
    }

    return {
      ...point,
      changeFromPrev,
      changePercent,
      movement,
    };
  });

  const prevTotal = Math.round(previousPeriodRevenue || 0);
  const growth = computeGrowthPercent(totalRevenue, prevTotal);
  const averageRevenue = series.length ? Math.round(totalRevenue / series.length) : 0;

  return {
    range: rangeKey,
    granularity,
    label,
    comparisonLabel,
    totalRevenue,
    totalCollected,
    previousPeriodRevenue: prevTotal,
    growth,
    averageRevenue,
    totalBookings,
    completedBookings,
    upPeriods,
    downPeriods,
    peakPoint,
    lowPoint,
    series,
  };
}

async function fetchRevenueTrendData(trendRange, tzOffset) {
  const format = trendRange.granularity === 'monthly' ? '%Y-%m' : '%Y-%m-%d';
  const currentMatch = { createdAt: { $gte: trendRange.startDate, $lte: trendRange.endDate } };
  const prevMatch = {
    bookingStatus: BOOKING_STATUS.COMPLETED,
    createdAt: { $gte: trendRange.prevStartDate, $lte: trendRange.prevEndDate },
  };

  const [buckets, prevRows] = await Promise.all([
    Booking.aggregate([
      { $match: currentMatch },
      {
        $group: {
          _id: { $dateToString: { format, date: '$createdAt', timezone: tzOffset } },
          totalBookings: { $sum: 1 },
          completedBookings: { $sum: { $cond: [COMPLETED_COND, 1, 0] } },
          cancelledBookings: { $sum: { $cond: [CANCELLED_COND, 1, 0] } },
          revenue: { $sum: { $cond: [COMPLETED_COND, FARE_EXPR, 0] } },
          collected: {
            $sum: { $cond: [PAID_COND, { $ifNull: ['$payment.amount', '$estimatedFare'] }, 0] },
          },
        },
      },
      { $sort: { _id: 1 } },
    ]),
    Booking.aggregate([
      { $match: prevMatch },
      { $group: { _id: null, total: { $sum: FARE_EXPR } } },
    ]),
  ]);

  return buildContinuousTrendSeries({
    buckets,
    startDate: trendRange.startDate,
    endDate: trendRange.endDate,
    granularity: trendRange.granularity,
    previousPeriodRevenue: prevRows[0]?.total || 0,
    rangeKey: trendRange.rangeKey,
    label: trendRange.label,
    comparisonLabel: trendRange.comparisonLabel,
  });
}

/**
 * Resolves `mode`, `month`, `from`, `to` query parameters into concrete Date
 * bounds and a human-readable label.
 */
function resolveDateFilter(query = {}) {
  const rawMode = query.mode;
  const rawMonth = query.month;
  const rawFrom = query.from;
  const rawTo = query.to;

  const effectiveMode =
    rawMode === 'monthly' || (!rawMode && rawMonth)
      ? 'monthly'
      : rawMode === 'date' || (!rawMode && (rawFrom || rawTo))
        ? 'date'
        : 'all';

  if (effectiveMode === 'monthly') {
    const monthStr = rawMonth || formatYm(new Date());
    const [y, m] = monthStr.split('-').map(Number);
    const startDate = new Date(y, m - 1, 1, 0, 0, 0, 0);
    const endDate = new Date(y, m, 0, 23, 59, 59, 999);
    return {
      mode: 'monthly',
      month: monthStr,
      from: formatYmd(startDate),
      to: formatYmd(endDate),
      startDate,
      endDate,
      label: MONTH_FORMAT.format(startDate),
    };
  }

  if (effectiveMode === 'date' && (rawFrom || rawTo)) {
    const startDate = rawFrom ? parseYmd(rawFrom, false) : null;
    const endDate = rawTo ? parseYmd(rawTo, true) : null;
    let label = 'Custom date range';
    if (rawFrom && rawTo) {
      label =
        rawFrom === rawTo
          ? formatDayLabel(rawFrom)
          : `${formatDayLabel(rawFrom)} – ${formatDayLabel(rawTo)}`;
    } else if (rawFrom) {
      label = `From ${formatDayLabel(rawFrom)}`;
    } else if (rawTo) {
      label = `Up to ${formatDayLabel(rawTo)}`;
    }

    return {
      mode: 'date',
      month: null,
      from: rawFrom || null,
      to: rawTo || null,
      startDate,
      endDate,
      label,
    };
  }

  return {
    mode: 'all',
    month: null,
    from: null,
    to: null,
    startDate: null,
    endDate: null,
    label: 'All time',
  };
}

function buildCreatedAtMatch(startDate, endDate) {
  if (!startDate && !endDate) return {};
  const range = {};
  if (startDate) range.$gte = startDate;
  if (endDate) range.$lte = endDate;
  return { createdAt: range };
}

const FARE_EXPR = { $ifNull: ['$finalFare', '$estimatedFare'] };
const COMPLETED_COND = { $eq: ['$bookingStatus', BOOKING_STATUS.COMPLETED] };
const CANCELLED_COND = { $eq: ['$bookingStatus', BOOKING_STATUS.CANCELLED] };
const PAID_COND = { $eq: ['$paymentStatus', PAYMENT_STATUS.PAID] };

/**
 * Shared aggregation pass for revenue, booking status counts, payment queue,
 * and period breakdowns (daily, monthly, payment method, vehicle category).
 */
async function aggregateBookingMetrics(dateMatch, tzOffset) {
  const hasFilter = Object.keys(dateMatch).length > 0;
  const matchStage = hasFilter ? [{ $match: dateMatch }] : [];

  // In unfiltered mode, cap the daily series to the most recent 30 days so a
  // multi-year database doesn't return thousands of daily rows on dashboard load.
  const thirtyDaysAgo = new Date(startOfToday().getTime() - 29 * 24 * 60 * 60 * 1000);
  const dailyMatch = hasFilter ? dateMatch : { createdAt: { $gte: thirtyDaysAgo } };

  const [
    revenueRows,
    bookingTotals,
    statusRows,
    paymentRows,
    dailyRows,
    monthlyRows,
    paymentMethodRows,
    vehicleTypeRows,
  ] = await Promise.all([
    Booking.aggregate([
      { $match: { bookingStatus: BOOKING_STATUS.COMPLETED, ...dateMatch } },
      {
        $group: {
          _id: null,
          total: { $sum: FARE_EXPR },
          count: { $sum: 1 },
        },
      },
    ]),

    Booking.countDocuments(dateMatch),

    Booking.aggregate([
      ...matchStage,
      { $group: { _id: '$bookingStatus', count: { $sum: 1 } } },
    ]),

    Booking.aggregate([
      ...matchStage,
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
              $cond: [PAID_COND, { $ifNull: ['$payment.amount', '$estimatedFare'] }, 0],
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

    Booking.aggregate([
      { $match: dailyMatch },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: tzOffset } },
          totalBookings: { $sum: 1 },
          completedBookings: { $sum: { $cond: [COMPLETED_COND, 1, 0] } },
          cancelledBookings: { $sum: { $cond: [CANCELLED_COND, 1, 0] } },
          revenue: { $sum: { $cond: [COMPLETED_COND, FARE_EXPR, 0] } },
          collected: {
            $sum: { $cond: [PAID_COND, { $ifNull: ['$payment.amount', '$estimatedFare'] }, 0] },
          },
        },
      },
      { $sort: { _id: 1 } },
    ]),

    Booking.aggregate([
      ...matchStage,
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m', date: '$createdAt', timezone: tzOffset } },
          totalBookings: { $sum: 1 },
          completedBookings: { $sum: { $cond: [COMPLETED_COND, 1, 0] } },
          cancelledBookings: { $sum: { $cond: [CANCELLED_COND, 1, 0] } },
          revenue: { $sum: { $cond: [COMPLETED_COND, FARE_EXPR, 0] } },
          collected: {
            $sum: { $cond: [PAID_COND, { $ifNull: ['$payment.amount', '$estimatedFare'] }, 0] },
          },
        },
      },
      { $sort: { _id: 1 } },
      { $limit: 24 },
    ]),

    Booking.aggregate([
      ...matchStage,
      {
        $group: {
          _id: { $ifNull: ['$paymentMethod', 'Unknown'] },
          totalBookings: { $sum: 1 },
          completedBookings: { $sum: { $cond: [COMPLETED_COND, 1, 0] } },
          revenue: { $sum: { $cond: [COMPLETED_COND, FARE_EXPR, 0] } },
        },
      },
      { $sort: { revenue: -1, totalBookings: -1 } },
    ]),

    Booking.aggregate([
      ...matchStage,
      {
        $group: {
          _id: { $ifNull: ['$vehicleTypeName', 'Uncategorised'] },
          totalBookings: { $sum: 1 },
          completedBookings: { $sum: { $cond: [COMPLETED_COND, 1, 0] } },
          revenue: { $sum: { $cond: [COMPLETED_COND, FARE_EXPR, 0] } },
        },
      },
      { $sort: { revenue: -1, totalBookings: -1 } },
    ]),
  ]);

  const revenueAgg = revenueRows[0] || { total: 0, count: 0 };
  const paymentTotals = paymentRows[0] || {
    awaitingVerification: 0,
    collected: 0,
    outstanding: 0,
  };
  const byStatus = Object.fromEntries(statusRows.map((row) => [row._id, row.count]));

  const totalRevenue = Math.round(revenueAgg.total || 0);
  const completedCount = revenueAgg.count || 0;

  return {
    revenue: {
      total: totalRevenue,
      completedBookings: completedCount,
      averageFare: completedCount > 0 ? Math.round(totalRevenue / completedCount) : 0,
    },
    bookings: {
      total: bookingTotals,
      byStatus,
      pending: byStatus[BOOKING_STATUS.PENDING] || 0,
      active:
        (byStatus[BOOKING_STATUS.DRIVER_ASSIGNED] || 0) +
        (byStatus[BOOKING_STATUS.DRIVER_ARRIVED] || 0) +
        (byStatus[BOOKING_STATUS.IN_PROGRESS] || 0),
      completed: byStatus[BOOKING_STATUS.COMPLETED] || 0,
      cancelled: byStatus[BOOKING_STATUS.CANCELLED] || 0,
    },
    payments: {
      awaitingVerification: paymentTotals.awaitingVerification || 0,
      collected: Math.round(paymentTotals.collected || 0),
      outstanding: Math.round(paymentTotals.outstanding || 0),
    },
    breakdown: {
      daily: dailyRows.map((row) => ({
        date: row._id,
        label: formatDayLabel(row._id),
        totalBookings: row.totalBookings,
        completedBookings: row.completedBookings,
        cancelledBookings: row.cancelledBookings,
        revenue: Math.round(row.revenue || 0),
        collected: Math.round(row.collected || 0),
      })),
      monthly: monthlyRows.map((row) => ({
        month: row._id,
        label: formatMonthLabel(row._id),
        totalBookings: row.totalBookings,
        completedBookings: row.completedBookings,
        cancelledBookings: row.cancelledBookings,
        revenue: Math.round(row.revenue || 0),
        collected: Math.round(row.collected || 0),
      })),
      byPaymentMethod: paymentMethodRows.map((row) => ({
        method: row._id,
        totalBookings: row.totalBookings,
        completedBookings: row.completedBookings,
        revenue: Math.round(row.revenue || 0),
      })),
      byVehicleType: vehicleTypeRows.map((row) => ({
        vehicleType: row._id,
        totalBookings: row.totalBookings,
        completedBookings: row.completedBookings,
        revenue: Math.round(row.revenue || 0),
      })),
    },
  };
}

const summary = asyncHandler(async (req, res) => {
  const filter = resolveDateFilter(req.query);
  const dateMatch = buildCreatedAtMatch(filter.startDate, filter.endDate);
  const tzOffset = localTimezoneOffsetString();

  const todayStart = startOfToday();
  const monthStart = new Date(todayStart);
  monthStart.setDate(1);
  const prevMonthStart = new Date(monthStart.getFullYear(), monthStart.getMonth() - 1, 1);
  const prevMonthEnd = new Date(monthStart.getTime() - 1);

  const defaultTrendRange = resolveTrendRange(
    filter.mode === 'all' ? { range: '30d' } : req.query
  );

  // Rolling windows for the activity figures, as distinct from `monthStart`
  // above, which is the calendar month the revenue card reports on.
  const weekStart = new Date(todayStart.getTime() - 7 * 24 * 60 * 60 * 1000);
  const monthWindowStart = new Date(todayStart.getTime() - 30 * 24 * 60 * 60 * 1000);

  const [
    metrics,
    thisMonthRevenueRows,
    prevMonthRevenueRows,
    revenueTrend,
    bookingsToday,
    customerTotal,
    customersToday,
    customerLoginRows,
    activeVehicleTypes,
    fleetCounts,
    driverCounts,
    recentBookings,
  ] = await Promise.all([
    aggregateBookingMetrics(dateMatch, tzOffset),

    // Calendar-month revenue always stays available for reference alongside the filtered total.
    Booking.aggregate([
      {
        $match: {
          bookingStatus: BOOKING_STATUS.COMPLETED,
          createdAt: { $gte: monthStart },
        },
      },
      { $group: { _id: null, total: { $sum: FARE_EXPR } } },
    ]),

    Booking.aggregate([
      {
        $match: {
          bookingStatus: BOOKING_STATUS.COMPLETED,
          createdAt: { $gte: prevMonthStart, $lte: prevMonthEnd },
        },
      },
      { $group: { _id: null, total: { $sum: FARE_EXPR } } },
    ]),

    fetchRevenueTrendData(defaultTrendRange, tzOffset),

    Booking.countDocuments({ createdAt: { $gte: todayStart } }),

    Customer.countDocuments({}),
    Customer.countDocuments({ createdAt: { $gte: todayStart } }),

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
    Vehicle.availabilityCounts(),
    Driver.statusCounts(),

    Booking.find(dateMatch).sort({ createdAt: -1 }).limit(8),
  ]);

  const customerLogins = customerLoginRows[0] || {
    everLoggedIn: 0,
    loggedInToday: 0,
    activeLast7Days: 0,
    activeLast30Days: 0,
    totalLogins: 0,
  };

  const thisMonthTotal = Math.round(thisMonthRevenueRows[0]?.total || 0);
  const prevMonthTotal = Math.round(prevMonthRevenueRows[0]?.total || 0);
  const monthGrowth = computeGrowthPercent(thisMonthTotal, prevMonthTotal);
  const currencySymbol = recentBookings[0]?.fareBreakdown?.currencySymbol || '₹';

  return ok(
    res,
    {
      filter: {
        mode: filter.mode,
        month: filter.month,
        from: filter.from,
        to: filter.to,
        label: filter.label,
        startDate: filter.startDate ? filter.startDate.toISOString() : null,
        endDate: filter.endDate ? filter.endDate.toISOString() : null,
      },

      revenue: {
        total: metrics.revenue.total,
        thisMonth: thisMonthTotal,
        previousMonth: prevMonthTotal,
        monthGrowth,
        completedBookings: metrics.revenue.completedBookings,
        averageFare: metrics.revenue.averageFare,
        currencySymbol,
        basis:
          filter.mode === 'all'
            ? 'Completed bookings only'
            : `Completed bookings · ${filter.label}`,
      },

      bookings: {
        ...metrics.bookings,
        today: bookingsToday,
      },

      customers: {
        total: customerTotal,
        today: customersToday,
        registered: customerTotal,
        everLoggedIn: customerLogins.everLoggedIn || 0,
        neverLoggedIn: Math.max(0, customerTotal - (customerLogins.everLoggedIn || 0)),
        loggedInToday: customerLogins.loggedInToday || 0,
        activeLast7Days: customerLogins.activeLast7Days || 0,
        activeLast30Days: customerLogins.activeLast30Days || 0,
        totalLogins: customerLogins.totalLogins || 0,
        activeBasis: 'Signed in within the last 30 days',
      },

      vehicles: {
        total: fleetCounts.total,
        available: fleetCounts.available,
        booked: fleetCounts.booked,
        underMaintenance: fleetCounts.underMaintenance,
        availableInApp: fleetCounts.availableInApp,
        hiddenFromApp: fleetCounts.hiddenFromApp,
        activeCategories: activeVehicleTypes,
      },

      payments: {
        ...metrics.payments,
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

      reportBreakdown: metrics.breakdown,
      revenueTrend,
      recentBookings: recentBookings.map((booking) => booking.toListJSON()),
    },
    'OK'
  );
});

/**
 * GET /admin/dashboard/revenue-trend
 *
 * Returns a continuous time series (zero-filled for quiet days/months) plus
 * period-over-period growth/decline comparisons for the Dashboard Revenue Graph.
 */
const revenueTrend = asyncHandler(async (req, res) => {
  const tzOffset = localTimezoneOffsetString();
  const trendRange = resolveTrendRange(req.query);
  const trend = await fetchRevenueTrendData(trendRange, tzOffset);

  return ok(res, trend, 'OK');
});

const revenueReport = asyncHandler(async (req, res) => {
  const filter = resolveDateFilter(req.query);
  const dateMatch = buildCreatedAtMatch(filter.startDate, filter.endDate);
  const tzOffset = localTimezoneOffsetString();

  const [metrics, bookingDocs] = await Promise.all([
    aggregateBookingMetrics(dateMatch, tzOffset),
    Booking.find(dateMatch)
      .sort({ createdAt: -1 })
      .limit(5000)
      .select(
        'bookingCode createdAt completedAt customerName customerPhone bookingType vehicleTypeName vehicle pickup destination bookingStatus paymentMethod paymentStatus estimatedFare finalFare fareBreakdown.currencySymbol'
      )
      .lean(),
  ]);

  const currencySymbol = bookingDocs[0]?.fareBreakdown?.currencySymbol || '₹';

  const bookings = bookingDocs.map((b) => {
    const fare = Math.round(b.finalFare == null ? b.estimatedFare || 0 : b.finalFare);
    const isCompleted = b.bookingStatus === BOOKING_STATUS.COMPLETED;
    return {
      id: b._id.toString(),
      bookingCode: b.bookingCode,
      createdAt: b.createdAt,
      completedAt: b.completedAt || null,
      customerName: b.customerName || '',
      customerPhone: b.customerPhone || '',
      bookingType: b.bookingType || 'trip',
      vehicleTypeName: b.vehicleTypeName || '',
      vehicleName: b.vehicle?.name || '',
      registrationNumber: b.vehicle?.registrationNumber || '',
      pickupAddress: b.pickup?.address || '',
      destinationAddress: b.destination?.address || '',
      bookingStatus: b.bookingStatus,
      paymentMethod: b.paymentMethod || '',
      paymentStatus: b.paymentStatus || '',
      estimatedFare: Math.round(b.estimatedFare || 0),
      finalFare: b.finalFare == null ? null : Math.round(b.finalFare),
      fare,
      revenueRecognized: isCompleted ? fare : 0,
      currencySymbol: b.fareBreakdown?.currencySymbol || currencySymbol,
    };
  });

  return ok(
    res,
    {
      generatedAt: new Date().toISOString(),
      filter: {
        mode: filter.mode,
        month: filter.month,
        from: filter.from,
        to: filter.to,
        label: filter.label,
        startDate: filter.startDate ? filter.startDate.toISOString() : null,
        endDate: filter.endDate ? filter.endDate.toISOString() : null,
      },
      summary: {
        totalRevenue: metrics.revenue.total,
        completedBookings: metrics.revenue.completedBookings,
        averageFare: metrics.revenue.averageFare,
        totalBookings: metrics.bookings.total,
        pendingBookings: metrics.bookings.pending,
        activeBookings: metrics.bookings.active,
        cancelledBookings: metrics.bookings.cancelled,
        collectedPayments: metrics.payments.collected,
        outstandingPayments: metrics.payments.outstanding,
        awaitingVerification: metrics.payments.awaitingVerification,
        currencySymbol,
        basis: 'Completed bookings only',
      },
      breakdown: metrics.breakdown,
      bookings,
    },
    'OK'
  );
});

module.exports = {
  summary,
  revenueTrend,
  revenueReport,
  resolveDateFilter,
  resolveTrendRange,
  buildContinuousTrendSeries,
  computeGrowthPercent,
  buildCreatedAtMatch,
  localTimezoneOffsetString,
};
