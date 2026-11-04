'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test_access_secret_value';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test_refresh_secret_value';
process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/test';

const VehicleHold = require('../src/models/VehicleHold');
const hireService = require('../src/services/hire.service');
const { HIRE_LIMITS, PAYMENT_STATUS } = require('../src/constants/domain');

/**
 * The hire day arithmetic and the period rules. All pure: no database, because
 * these are the functions whose correctness decides whether a car gets let
 * twice, and they should be testable without one.
 */

/** A local-time date, so the day-key tests are not at the mercy of the offset. */
function local(year, month, day, hour = 0, minute = 0) {
  return new Date(year, month - 1, day, hour, minute);
}

test.describe('billableDays', () => {
  test('a same-day hire is one day', () => {
    assert.equal(
      hireService.billableDays(local(2026, 11, 12, 9), local(2026, 11, 12, 18)),
      1
    );
  });

  test('exactly 24 hours is one day', () => {
    assert.equal(
      hireService.billableDays(local(2026, 11, 12, 9), local(2026, 11, 13, 9)),
      1
    );
  });

  test('three whole days is three', () => {
    assert.equal(
      hireService.billableDays(local(2026, 11, 12, 9), local(2026, 11, 15, 9)),
      3
    );
  });

  test('any meaningful part of a further day rounds up', () => {
    // 09:00 on the 12th to 18:00 on the 15th is 3 days 9 hours -> 4.
    assert.equal(
      hireService.billableDays(local(2026, 11, 12, 9), local(2026, 11, 15, 18)),
      4
    );
    // An hour over 24 is two days: well past the grace window.
    assert.equal(
      hireService.billableDays(local(2026, 11, 12, 9), local(2026, 11, 13, 10)),
      2
    );
  });

  /**
   * The grace window, which is the difference between a correct bill and an
   * angry customer. A client computing "three days from now" evaluates its two
   * ends milliseconds apart, and that must not cost a day.
   */
  test('a trivial overshoot does not add a day', () => {
    const start = local(2026, 11, 12, 9);
    const oneMsOver = new Date(start.getTime() + 3 * 24 * 60 * 60 * 1000 + 1);
    assert.equal(hireService.billableDays(start, oneMsOver), 3);
  });

  test('a few minutes late does not add a day', () => {
    assert.equal(
      hireService.billableDays(local(2026, 11, 12, 9), local(2026, 11, 15, 9, 10)),
      3
    );
  });

  test('past the grace window it does', () => {
    const justOver = HIRE_LIMITS.DAY_ROUNDING_GRACE_MINUTES + 5;
    assert.equal(
      hireService.billableDays(local(2026, 11, 12, 9), local(2026, 11, 15, 9, justOver)),
      4
    );
  });

  test('never returns less than one day', () => {
    assert.equal(
      hireService.billableDays(local(2026, 11, 12, 9), local(2026, 11, 12, 9)),
      HIRE_LIMITS.MIN_DAYS
    );
  });
});

test.describe('VehicleHold day keys', () => {
  test('a day key is the local date, not the UTC one', () => {
    // 02:00 local on the 12th is the 11th in UTC for any positive offset. The
    // key must still say the 12th, or the hold lands on the wrong day.
    assert.equal(VehicleHold.dayKey(local(2026, 11, 12, 2)), '2026-11-12');
    assert.equal(VehicleHold.dayKey(local(2026, 11, 12, 23, 30)), '2026-11-12');
  });

  test('pads months and days', () => {
    assert.equal(VehicleHold.dayKey(local(2026, 1, 5)), '2026-01-05');
  });

  test('a null for an unparseable value', () => {
    assert.equal(VehicleHold.dayKey('not a date'), null);
  });

  test('holds the start day up to but not including the end day', () => {
    // The 15th is the day the car comes back, so it is free for someone else.
    assert.deepEqual(
      VehicleHold.dayKeysFor(local(2026, 11, 12, 9), local(2026, 11, 15, 9)),
      ['2026-11-12', '2026-11-13', '2026-11-14']
    );
  });

  test('a same-day hire still takes that day off the market', () => {
    assert.deepEqual(
      VehicleHold.dayKeysFor(local(2026, 11, 12, 9), local(2026, 11, 12, 18)),
      ['2026-11-12']
    );
  });

  test('a return time later in the day does not add a day', () => {
    // Billable days rounds 12th 09:00 -> 15th 18:00 up to 4, but the car is
    // physically out on three calendar days plus the 15th it comes back on.
    assert.deepEqual(
      VehicleHold.dayKeysFor(local(2026, 11, 12, 9), local(2026, 11, 15, 18)),
      ['2026-11-12', '2026-11-13', '2026-11-14']
    );
  });

  test('crosses a month boundary', () => {
    assert.deepEqual(
      VehicleHold.dayKeysFor(local(2026, 10, 30, 9), local(2026, 11, 2, 9)),
      ['2026-10-30', '2026-10-31', '2026-11-01']
    );
  });

  test('crosses a leap day', () => {
    assert.deepEqual(
      VehicleHold.dayKeysFor(local(2028, 2, 28, 9), local(2028, 3, 1, 9)),
      ['2028-02-28', '2028-02-29']
    );
  });

  test('two hires that meet on one day do not overlap', () => {
    const first = VehicleHold.dayKeysFor(local(2026, 11, 12, 9), local(2026, 11, 15, 9));
    const second = VehicleHold.dayKeysFor(local(2026, 11, 15, 9), local(2026, 11, 17, 9));

    const shared = first.filter((day) => second.includes(day));
    assert.deepEqual(shared, [], 'a handover day must not be claimed twice');
  });

  test('an empty list for an unparseable period', () => {
    assert.deepEqual(VehicleHold.dayKeysFor('nope', 'also nope'), []);
  });
});

test.describe('assertPeriodSane', () => {
  const tomorrow = () => new Date(Date.now() + 24 * 60 * 60 * 1000);
  const inDays = (n) => new Date(Date.now() + n * 24 * 60 * 60 * 1000);

  test('accepts a sensible period', () => {
    const result = hireService.assertPeriodSane(tomorrow(), inDays(4));
    assert.equal(result.days, 3);
  });

  test('refuses a period that ends before it starts', () => {
    assert.throws(
      () => hireService.assertPeriodSane(inDays(4), tomorrow()),
      /return date must be after/i
    );
  });

  test('refuses a period of zero length', () => {
    const at = tomorrow();
    assert.throws(() => hireService.assertPeriodSane(at, at), /return date must be after/i);
  });

  test('refuses a start in the past', () => {
    assert.throws(() => hireService.assertPeriodSane(inDays(-2), inDays(1)), /cannot be in the past/i);
  });

  test('tolerates a start just inside the grace window', () => {
    // A form opened a few minutes ago must still submit.
    const justPast = new Date(Date.now() - (HIRE_LIMITS.START_GRACE_MINUTES - 5) * 60 * 1000);
    const result = hireService.assertPeriodSane(justPast, inDays(2));
    assert.ok(result.days >= 1);
  });

  test('refuses a hire longer than the maximum', () => {
    assert.throws(
      () => hireService.assertPeriodSane(tomorrow(), inDays(HIRE_LIMITS.MAX_DAYS + 5)),
      /at most/i
    );
  });

  test('refuses a hire booked too far ahead', () => {
    const start = inDays(HIRE_LIMITS.MAX_ADVANCE_DAYS + 10);
    const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
    assert.throws(() => hireService.assertPeriodSane(start, end), /days ahead/i);
  });

  test('refuses an unparseable date', () => {
    assert.throws(() => hireService.assertPeriodSane('nope', inDays(2)), /valid start and end/i);
  });
});

test.describe('hireFareBreakdown', () => {
  const hire = {
    days: 3,
    dailyRate: 2200,
    hireCharge: 6600,
    securityDeposit: 3000,
  };

  test('the total is the hire charge plus the deposit', () => {
    const breakdown = hireService.hireFareBreakdown({
      hire,
      currency: 'INR',
      currencySymbol: '₹',
    });

    assert.equal(breakdown.total, 9600);
    assert.equal(breakdown.subtotal, 6600);
    assert.equal(breakdown.baseFare, 6600);
  });

  test('the deposit is a separate, labelled line', () => {
    const breakdown = hireService.hireFareBreakdown({
      hire,
      currency: 'INR',
      currencySymbol: '₹',
    });

    assert.equal(breakdown.additionalCharges.length, 1);
    assert.match(breakdown.additionalCharges[0].label, /refundable/i);
    assert.equal(breakdown.additionalCharges[0].amount, 3000);
  });

  test('no deposit means no deposit line', () => {
    const breakdown = hireService.hireFareBreakdown({
      hire: { ...hire, securityDeposit: 0 },
      currency: 'INR',
      currencySymbol: '₹',
    });

    assert.deepEqual(breakdown.additionalCharges, []);
    assert.equal(breakdown.total, 6600);
  });

  test('the distance line items are zero, not absent', () => {
    const breakdown = hireService.hireFareBreakdown({
      hire,
      currency: 'INR',
      currencySymbol: '₹',
    });

    // Present-and-zero, so no client has to defend against a missing key.
    assert.equal(breakdown.distanceFare, 0);
    assert.equal(breakdown.timeFare, 0);
    assert.equal(breakdown.surgeMultiplier, 1);
    assert.equal(breakdown.taxAmount, 0);
  });
});

test.describe('categoryLabel', () => {
  test('prefers the assigned bookable category', () => {
    const label = hireService.categoryLabel({
      category: 'suv',
      vehicleTypeId: { _id: 'abc', name: 'Premium SUV', code: 'PSUV' },
    });

    assert.equal(label.name, 'Premium SUV');
    assert.equal(label.code, 'PSUV');
  });

  test('falls back to the vehicle category, titled', () => {
    const label = hireService.categoryLabel({ category: 'car', vehicleTypeId: null });
    assert.equal(label.name, 'Car');
    assert.equal(label.code, 'CAR');
  });

  test('uppercases a short category, since those are acronyms', () => {
    assert.equal(hireService.categoryLabel({ category: 'suv' }).name, 'SUV');
    assert.equal(hireService.categoryLabel({ category: 'van' }).name, 'Van');
  });

  test('never returns an empty name, since the field is required', () => {
    const label = hireService.categoryLabel({});
    assert.ok(label.name && label.name.length > 0);
  });
});

test.describe('payment statuses', () => {
  test('Awaiting Verification sits between Pending and Paid', () => {
    // The state the whole GPay flow depends on; a rename breaks both clients.
    assert.equal(PAYMENT_STATUS.AWAITING_VERIFICATION, 'Awaiting Verification');
    assert.equal(PAYMENT_STATUS.PENDING, 'Pending');
    assert.equal(PAYMENT_STATUS.PAID, 'Paid');
  });
});
