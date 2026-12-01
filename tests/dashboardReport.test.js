'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test_access_secret_value';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test_refresh_secret_value';
process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/test';

const { dashboardReportQuerySchema } = require('../src/validators/admin');
const {
  resolveDateFilter,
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
