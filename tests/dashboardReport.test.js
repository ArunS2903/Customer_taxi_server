'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test_access_secret_value';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test_refresh_secret_value';
process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/test';

const { dashboardReportQuerySchema, revenueTrendQuerySchema } = require('../src/validators/admin');
const {
  resolveDateFilter,
  resolveTrendRange,
  buildContinuousTrendSeries,
  computeGrowthPercent,
  buildCreatedAtMatch,
  localTimezoneOffsetString,
} = require('../src/controllers/admin/dashboard.controller');

test.describe('dashboardReportQuerySchema', () => {
  test('accepts empty query for default all-time view', () => {
    const parsed = dashboardReportQuerySchema.safeParse({});
    assert.equal(parsed.success, true);
  });

  test('ignores empty strings sent from cleared form controls', () => {
    const parsed = dashboardReportQuerySchema.safeParse({
      mode: '',
      month: '',
      from: '',
      to: '',
    });
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.mode, undefined);
    assert.equal(parsed.data.month, undefined);
    assert.equal(parsed.data.from, undefined);
    assert.equal(parsed.data.to, undefined);
  });

  test('accepts valid monthly query', () => {
    const parsed = dashboardReportQuerySchema.safeParse({
      mode: 'monthly',
      month: '2026-12',
    });
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.mode, 'monthly');
    assert.equal(parsed.data.month, '2026-12');
  });

  test('rejects invalid month format or out-of-range month', () => {
    assert.equal(dashboardReportQuerySchema.safeParse({ month: '2026-13' }).success, false);
    assert.equal(dashboardReportQuerySchema.safeParse({ month: '12-2026' }).success, false);
  });

  test('rejects invalid calendar dates such as Feb 30', () => {
    const parsed = dashboardReportQuerySchema.safeParse({
      mode: 'date',
      from: '2026-02-30',
    });
    assert.equal(parsed.success, false);
  });

  test('rejects date range where end date precedes start date', () => {
    const parsed = dashboardReportQuerySchema.safeParse({
      mode: 'date',
      from: '2026-12-15',
      to: '2026-12-01',
    });
    assert.equal(parsed.success, false);
    assert.match(parsed.error.issues[0].message, /on or after/i);
  });
});

test.describe('resolveDateFilter', () => {
  test('resolves all-time mode when no filter parameters are supplied', () => {
    const filter = resolveDateFilter({});
    assert.equal(filter.mode, 'all');
    assert.equal(filter.startDate, null);
    assert.equal(filter.endDate, null);
    assert.equal(filter.label, 'All time');
    assert.deepEqual(buildCreatedAtMatch(filter.startDate, filter.endDate), {});
  });

  test('resolves monthly bounds from start to end of calendar month', () => {
    const filter = resolveDateFilter({ mode: 'monthly', month: '2026-02' });
    assert.equal(filter.mode, 'monthly');
    assert.equal(filter.month, '2026-02');
    assert.equal(filter.from, '2026-02-01');
    assert.equal(filter.to, '2026-02-28');
    assert.equal(filter.startDate.getFullYear(), 2026);
    assert.equal(filter.startDate.getMonth(), 1);
    assert.equal(filter.startDate.getDate(), 1);
    assert.equal(filter.startDate.getHours(), 0);
    assert.equal(filter.endDate.getFullYear(), 2026);
    assert.equal(filter.endDate.getMonth(), 1);
    assert.equal(filter.endDate.getDate(), 28);
    assert.equal(filter.endDate.getHours(), 23);
    assert.equal(filter.endDate.getMinutes(), 59);
    assert.equal(filter.label, 'February 2026');
  });

  test('resolves single-day date filter when from equals to', () => {
    const filter = resolveDateFilter({ mode: 'date', from: '2026-12-01', to: '2026-12-01' });
    assert.equal(filter.mode, 'date');
    assert.equal(filter.from, '2026-12-01');
    assert.equal(filter.to, '2026-12-01');
    assert.equal(filter.startDate.getHours(), 0);
    assert.equal(filter.endDate.getHours(), 23);
    assert.match(filter.label, /01 Dec 2026/);
    assert.ok(!filter.label.includes('–'));
  });

  test('resolves date range filter with both bounds', () => {
    const filter = resolveDateFilter({ mode: 'date', from: '2026-12-01', to: '2026-12-15' });
    assert.equal(filter.mode, 'date');
    assert.match(filter.label, /01 Dec 2026 – 15 Dec 2026/);

    const match = buildCreatedAtMatch(filter.startDate, filter.endDate);
    assert.ok(match.createdAt.$gte instanceof Date);
    assert.ok(match.createdAt.$lte instanceof Date);
  });

  test('localTimezoneOffsetString returns ±HH:MM format', () => {
    assert.match(localTimezoneOffsetString(), /^[+-]\d{2}:\d{2}$/);
  });
});

test.describe('revenueTrendQuerySchema', () => {
  test('accepts supported rolling ranges', () => {
    for (const range of ['7d', '30d', '90d', '12m']) {
      const parsed = revenueTrendQuerySchema.safeParse({ range });
      assert.equal(parsed.success, true);
      assert.equal(parsed.data.range, range);
    }
  });

  test('rejects unsupported range values', () => {
    assert.equal(revenueTrendQuerySchema.safeParse({ range: '365d' }).success, false);
  });
});

test.describe('revenue trend series helpers', () => {
  test('computeGrowthPercent handles growth, decline, flat, and new growth', () => {
    assert.deepEqual(computeGrowthPercent(1200, 1000), {
      percent: 20,
      direction: 'up',
      isNew: false,
    });
    assert.deepEqual(computeGrowthPercent(800, 1000), {
      percent: -20,
      direction: 'down',
      isNew: false,
    });
    assert.deepEqual(computeGrowthPercent(0, 0), {
      percent: 0,
      direction: 'flat',
      isNew: false,
    });
    assert.deepEqual(computeGrowthPercent(500, 0), {
      percent: 100,
      direction: 'up',
      isNew: true,
    });
  });

  test('resolveTrendRange resolves 7d, 30d, 90d daily and 12m monthly windows', () => {
    const r7 = resolveTrendRange({ range: '7d' });
    assert.equal(r7.granularity, 'daily');
    assert.equal(r7.label, 'Last 7 days');

    const r90 = resolveTrendRange({ range: '90d' });
    assert.equal(r90.granularity, 'daily');
    assert.equal(r90.label, 'Last 3 months');

    const r12 = resolveTrendRange({ range: '12m' });
    assert.equal(r12.granularity, 'monthly');
    assert.equal(r12.label, 'Last 12 months');
  });

  test('buildContinuousTrendSeries zero-fills missing days and tracks upward and downward movements', () => {
    const startDate = new Date(2026, 11, 1, 0, 0, 0, 0);
    const endDate = new Date(2026, 11, 4, 23, 59, 59, 999);

    const result = buildContinuousTrendSeries({
      buckets: [
        { _id: '2026-12-01', revenue: 2000, collected: 2000, totalBookings: 1, completedBookings: 1, cancelledBookings: 0 },
        { _id: '2026-12-03', revenue: 5000, collected: 3000, totalBookings: 2, completedBookings: 2, cancelledBookings: 0 },
        { _id: '2026-12-04', revenue: 1500, collected: 1500, totalBookings: 1, completedBookings: 1, cancelledBookings: 0 },
      ],
      startDate,
      endDate,
      granularity: 'daily',
      previousPeriodRevenue: 6000,
      rangeKey: 'custom',
      label: 'Dec 1 - Dec 4',
      comparisonLabel: 'vs prior 4 days',
    });

    assert.equal(result.series.length, 4);
    assert.equal(result.series[1].key, '2026-12-02');
    assert.equal(result.series[1].revenue, 0);
    assert.equal(result.series[1].movement, 'down');
    assert.equal(result.series[2].movement, 'up');
    assert.equal(result.series[3].movement, 'down');

    assert.equal(result.totalRevenue, 8500);
    assert.equal(result.upPeriods, 1);
    assert.equal(result.downPeriods, 2);
    assert.equal(result.peakPoint.key, '2026-12-03');
    assert.equal(result.lowPoint.key, '2026-12-02');
    assert.equal(result.growth.direction, 'up');
  });
});
