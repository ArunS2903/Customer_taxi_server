'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test_access_secret_value';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test_refresh_secret_value';
process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/test';

const {
  listCustomersQuerySchema,
  listActivityQuerySchema,
  listAuditQuerySchema,
  updateCustomerStatusSchema,
  statsQuerySchema,
  customerActivityQuerySchema,
  updateAdminContactSchema,
  signupSchema,
} = require('../src/validators/admin');

const {
  startOfToday,
  endOfToday,
  daysAgo,
  safeRegex,
  timezoneOffsetString,
  formatYmd,
  dayKeysBetween,
} = require('../src/utils/adminQuery');

const { CUSTOMER_STATUS } = require('../src/constants/domain');
const { ACTIVITY_ACTION, AUDIT_ACTION, ACTIVE_USE_ACTIONS } = require('../src/constants/admin');

/* --- Customer list query ---------------------------------------------- */

test.describe('listCustomersQuerySchema', () => {
  test('defaults to the first page, newest first', () => {
    const parsed = listCustomersQuerySchema.parse({});
    assert.equal(parsed.page, 1);
    assert.equal(parsed.limit, 20);
    assert.equal(parsed.sortBy, 'createdAt');
    assert.equal(parsed.sortDir, 'desc');
  });

  test('coerces the numeric query string a browser actually sends', () => {
    const parsed = listCustomersQuerySchema.parse({ page: '3', limit: '50', activeWithin: '7' });
    assert.equal(parsed.page, 3);
    assert.equal(parsed.limit, 50);
    assert.equal(parsed.activeWithin, 7);
  });

  test('caps the page size so one request cannot pull the whole register', () => {
    assert.equal(listCustomersQuerySchema.safeParse({ limit: '500' }).success, false);
    assert.equal(listCustomersQuerySchema.parse({ limit: '200' }).limit, 200);
  });

  test('neverLoggedIn arrives as a string and becomes a boolean', () => {
    assert.equal(listCustomersQuerySchema.parse({ neverLoggedIn: 'true' }).neverLoggedIn, true);
    assert.equal(listCustomersQuerySchema.parse({ neverLoggedIn: 'false' }).neverLoggedIn, false);
    // Absent means "no opinion", which is not the same as false.
    assert.equal(listCustomersQuerySchema.parse({}).neverLoggedIn, undefined);
  });

  test('rejects a status that is not a real customer status', () => {
    assert.equal(listCustomersQuerySchema.safeParse({ status: 'blocked' }).success, false);
    assert.equal(
      listCustomersQuerySchema.parse({ status: CUSTOMER_STATUS.SUSPENDED }).status,
      'suspended'
    );
  });

  test('rejects a sort column that has no index behind it', () => {
    assert.equal(listCustomersQuerySchema.safeParse({ sortBy: 'passwordHash' }).success, false);
  });

  test('strips unknown keys, so a filter cannot be smuggled in', () => {
    const parsed = listCustomersQuerySchema.parse({ tokenVersion: '9', passwordHash: 'x' });
    assert.equal('tokenVersion' in parsed, false);
    assert.equal('passwordHash' in parsed, false);
  });

  test('parses a registration date range', () => {
    const parsed = listCustomersQuerySchema.parse({ from: '2026-01-01', to: '2026-02-01' });
    assert.ok(parsed.from instanceof Date);
    assert.ok(parsed.to instanceof Date);
  });

  test('rejects a date that is not a date', () => {
    assert.equal(listCustomersQuerySchema.safeParse({ from: 'last tuesday' }).success, false);
  });
});

/* --- Activity log query ------------------------------------------------ */

test.describe('listActivityQuerySchema', () => {
  test('accepts every action the app records', () => {
    for (const action of Object.values(ACTIVITY_ACTION)) {
      assert.equal(listActivityQuerySchema.safeParse({ action }).success, true, action);
    }
  });

  test('rejects an action the app never writes', () => {
    assert.equal(listActivityQuerySchema.safeParse({ action: 'admin_login' }).success, false);
  });

  test('requires a real object id for the customer filter', () => {
    assert.equal(listActivityQuerySchema.safeParse({ customerId: '42' }).success, false);
    assert.equal(
      listActivityQuerySchema.safeParse({ customerId: '6b2140ebe3e29fcc928d2f6d' }).success,
      true
    );
  });

  test('defaults to 25 rows, newest first', () => {
    const parsed = listActivityQuerySchema.parse({});
    assert.equal(parsed.limit, 25);
    assert.equal(parsed.sortBy, 'createdAt');
    assert.equal(parsed.sortDir, 'desc');
  });
});

/* --- Admin audit query -------------------------------------------------- */

test.describe('listAuditQuerySchema', () => {
  test('accepts every audited admin action', () => {
    for (const action of Object.values(AUDIT_ACTION)) {
      assert.equal(listAuditQuerySchema.safeParse({ action }).success, true, action);
    }
  });

  test('rejects a customer-side action, which lives in the other collection', () => {
    assert.equal(listAuditQuerySchema.safeParse({ action: 'login' }).success, false);
  });

  test('filters by one admin, given a real id', () => {
    assert.equal(listAuditQuerySchema.safeParse({ adminId: 'superboss' }).success, false);
    assert.equal(
      listAuditQuerySchema.parse({ adminId: '6b2140ece3e29fcc928d2f93' }).adminId,
      '6b2140ece3e29fcc928d2f93'
    );
  });
});

/* --- Status change ------------------------------------------------------ */

test.describe('updateCustomerStatusSchema', () => {
  test('offers only the two statuses an operator may set', () => {
    assert.equal(updateCustomerStatusSchema.safeParse({ status: 'active' }).success, true);
    assert.equal(updateCustomerStatusSchema.safeParse({ status: 'suspended' }).success, true);
    /**
     * `deletion_requested` is the customer's own decision, made from the app.
     * An operator setting it would be recording a request the customer never
     * made, so the enum deliberately excludes it.
     */
    assert.equal(
      updateCustomerStatusSchema.safeParse({ status: 'deletion_requested' }).success,
      false
    );
  });

  test('carries an optional reason into the audit trail', () => {
    const parsed = updateCustomerStatusSchema.parse({ status: 'suspended', reason: 'Chargebacks' });
    assert.equal(parsed.reason, 'Chargebacks');
  });
});

/* --- Chart window ------------------------------------------------------- */

test.describe('statsQuerySchema', () => {
  test('defaults to a 30-day window', () => {
    assert.equal(statsQuerySchema.parse({}).days, 30);
  });

  test('bounds the window to a year', () => {
    assert.equal(statsQuerySchema.safeParse({ days: '0' }).success, false);
    assert.equal(statsQuerySchema.safeParse({ days: '366' }).success, false);
    assert.equal(statsQuerySchema.parse({ days: '365' }).days, 365);
  });

  test('customerActivityQuerySchema caps one customer\'s log', () => {
    assert.equal(customerActivityQuerySchema.parse({}).limit, 20);
    assert.equal(customerActivityQuerySchema.safeParse({ limit: '1000' }).success, false);
  });
});

/* --- Shared query helpers ---------------------------------------------- */

test.describe('adminQuery helpers', () => {
  test('startOfToday is local midnight, endOfToday the last millisecond', () => {
    const start = startOfToday();
    assert.equal(start.getHours(), 0);
    assert.equal(start.getMinutes(), 0);
    assert.equal(start.getSeconds(), 0);
    assert.equal(start.getMilliseconds(), 0);

    const end = endOfToday();
    assert.equal(end.getHours(), 23);
    assert.equal(end.getMilliseconds(), 999);
    assert.ok(end > start);
  });

  test('daysAgo rolls back from now, not from midnight', () => {
    const seven = daysAgo(7);
    const delta = Date.now() - seven.getTime();
    // Within a second of exactly seven days.
    assert.ok(Math.abs(delta - 7 * 86400000) < 1000, `off by ${delta - 7 * 86400000}ms`);
  });

  test('a wider window always starts earlier', () => {
    assert.ok(daysAgo(30) < daysAgo(7));
    assert.ok(daysAgo(7) < daysAgo(1));
  });

  test('safeRegex neutralises every character a search box can carry', () => {
    // A pasted phone number with brackets must not throw at the driver.
    assert.doesNotThrow(() => new RegExp(safeRegex('+91 (900) 000-0001')));
    // A dot must match a dot, not any character.
    assert.equal(new RegExp(safeRegex('a.b')).test('axb'), false);
    assert.equal(new RegExp(safeRegex('a.b')).test('a.b'), true);
    // An unbalanced bracket is a literal, not a syntax error.
    assert.doesNotThrow(() => new RegExp(safeRegex('Esha (Nair')));
    assert.equal(new RegExp(safeRegex('Esha (Nair')).test('Esha (Nair)'), true);
  });

  test('timezoneOffsetString is the +HH:MM form MongoDB accepts', () => {
    assert.match(timezoneOffsetString(), /^[+-]\d{2}:\d{2}$/);
    // Half-hour zones such as IST have to survive the minutes component.
    const offsetMinutes = -new Date().getTimezoneOffset();
    const [, hh, mm] = /^([+-]\d{2}):(\d{2})$/.exec(timezoneOffsetString());
    assert.equal(Math.abs(Number(hh)) * 60 + Number(mm), Math.abs(offsetMinutes));
  });

  test('formatYmd pads single-digit months and days', () => {
    assert.equal(formatYmd(new Date(2026, 0, 5)), '2026-01-05');
    assert.equal(formatYmd(new Date(2026, 11, 31)), '2026-12-31');
  });

  test('dayKeysBetween is inclusive at both ends', () => {
    const keys = dayKeysBetween(new Date(2026, 11, 1), new Date(2026, 11, 5));
    assert.deepEqual(keys, ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05']);
  });

  test('dayKeysBetween returns the single day when start and end match', () => {
    const keys = dayKeysBetween(new Date(2026, 11, 15, 9), new Date(2026, 11, 15, 22));
    assert.deepEqual(keys, ['2026-12-15']);
  });

  test('dayKeysBetween crosses a month and a year boundary', () => {
    assert.deepEqual(dayKeysBetween(new Date(2026, 0, 30), new Date(2026, 1, 2)), [
      '2026-01-30',
      '2026-01-31',
      '2026-02-01',
      '2026-02-02',
    ]);
    assert.deepEqual(dayKeysBetween(new Date(2026, 11, 31), new Date(2027, 0, 1)), [
      '2026-12-31',
      '2027-01-01',
    ]);
  });

  test('dayKeysBetween produces one key per calendar day of a 30-day window', () => {
    const end = new Date();
    const start = new Date(end);
    start.setDate(start.getDate() - 29);
    assert.equal(dayKeysBetween(start, end).length, 30);
  });
});

/* --- The definition of an active customer ------------------------------ */

test.describe('ACTIVE_USE_ACTIONS', () => {
  test('counts using the app, not leaving it', () => {
    assert.ok(ACTIVE_USE_ACTIONS.includes(ACTIVITY_ACTION.LOGIN));
    assert.ok(ACTIVE_USE_ACTIONS.includes(ACTIVITY_ACTION.BOOKING_CREATED));
    /**
     * Signing out is not activity: a logout row is always preceded by the
     * login that made it possible, so counting both would score a single
     * session as two uses. Registering is excluded for the same reason - the
     * registration path writes a login alongside it.
     */
    assert.equal(ACTIVE_USE_ACTIONS.includes(ACTIVITY_ACTION.LOGOUT), false);
    assert.equal(ACTIVE_USE_ACTIONS.includes(ACTIVITY_ACTION.REGISTER), false);
  });
});

/* --- The admin contact number ------------------------------------------ */

test.describe('admin mobile number', () => {
  test('normalises the spacing a pasted number carries', () => {
    assert.equal(
      updateAdminContactSchema.parse({ phone: ' +91 (987) 654-3210 ' }).phone,
      '+919876543210'
    );
  });

  test('null clears the number, which "optional" alone could not express', () => {
    assert.equal(updateAdminContactSchema.parse({ phone: null }).phone, null);
  });

  test('refuses a number with no country code rather than guessing one', () => {
    const result = updateAdminContactSchema.safeParse({ phone: '9876543210' });
    assert.equal(result.success, false);
    assert.match(result.error.issues[0].message, /country code/);
  });

  test('refuses a number that is too short or too long for E.164', () => {
    assert.equal(updateAdminContactSchema.safeParse({ phone: '+9112' }).success, false);
    assert.equal(
      updateAdminContactSchema.safeParse({ phone: '+9112345678901234567' }).success,
      false
    );
  });

  test('sign-up works without one, because it is optional', () => {
    const base = { name: 'Priya R', username: 'priya.r', email: 'priya@example.com', password: 'Passw0rd!' };
    assert.equal(signupSchema.safeParse(base).success, true);
    assert.equal(signupSchema.parse(base).phone, undefined);
    assert.equal(signupSchema.parse({ ...base, phone: '+919876543210' }).phone, '+919876543210');
  });

  test('sign-up still rejects a malformed number when one is given', () => {
    const base = { name: 'Priya R', username: 'priya.r', email: 'priya@example.com', password: 'Passw0rd!' };
    assert.equal(signupSchema.safeParse({ ...base, phone: 'call me' }).success, false);
  });
});
