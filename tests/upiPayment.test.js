'use strict';

/**
 * Direct UPI collection, and the rule that decides when money counts as
 * received.
 *
 * Set before anything is required: config/env.js reads process.env once, at
 * module load, so an assignment after the first require would be ignored and
 * these tests would silently exercise the Razorpay path instead.
 */
process.env.UPI_PAYEE_VPA = 'arun4315d29-2@okhdfcbank';
process.env.UPI_PAYEE_NAME = 'PP Travels & Cab';
process.env.RAZORPAY_KEY_ID = '';
process.env.RAZORPAY_KEY_SECRET = '';

const assert = require('node:assert/strict');
const { afterEach, describe, test } = require('node:test');
const Booking = require('../src/models/Booking');
const paymentService = require('../src/services/payment.service');
const { BOOKING_STATUS, PAYMENT_METHOD, PAYMENT_STATUS } = require('../src/constants/domain');

const originalFindOneAndUpdate = Booking.findOneAndUpdate;
const originalFindById = Booking.findById;
const originalFindOne = Booking.findOne;

afterEach(() => {
  Booking.findOneAndUpdate = originalFindOneAndUpdate;
  Booking.findById = originalFindById;
  Booking.findOne = originalFindOne;
});

function upiBooking(overrides = {}) {
  return {
    _id: 'booking-id',
    customerId: { toString: () => 'customer-id' },
    bookingCode: 'TX-000042',
    bookingStatus: BOOKING_STATUS.CONFIRMED,
    paymentMethod: PAYMENT_METHOD.GPAY,
    paymentStatus: PAYMENT_STATUS.PENDING,
    displayFare: 3200,
    payment: {
      amount: 3200,
      currency: 'INR',
      currencySymbol: '₹',
      gateway: 'upi',
      payeeVpa: 'arun4315d29-2@okhdfcbank',
      payeeName: 'PP Travels & Cab',
      isTruePayment: false,
    },
    ...overrides,
  };
}

describe('online payment availability', () => {
  test('a configured UPI ID is enough to offer online payment', () => {
    assert.equal(paymentService.isDirectUpiEnabled(), true);
    assert.equal(paymentService.isRazorpayEnabled(), false);
    assert.equal(paymentService.isGpayEnabled(), true);
    assert.equal(paymentService.onlineMode(), 'upi');
    assert.deepEqual(paymentService.offeredMethods(), [
      PAYMENT_METHOD.GPAY,
      PAYMENT_METHOD.CASH,
    ]);
  });

  test('the payee is reported for the app to display', () => {
    assert.deepEqual(paymentService.upiPayee(), {
      vpa: 'arun4315d29-2@okhdfcbank',
      name: 'PP Travels & Cab',
    });
  });
});

describe('the UPI intent', () => {
  test('carries the payee, the full amount and the booking reference', () => {
    const intent = paymentService.buildIntent(upiBooking());

    assert.ok(intent.intentUrl.startsWith('upi://pay?'));
    const params = new URLSearchParams(intent.intentUrl.split('?')[1]);

    assert.equal(params.get('pa'), 'arun4315d29-2@okhdfcbank');
    assert.equal(params.get('pn'), 'PP Travels & Cab');
    // Two decimals: UPI rejects anything else.
    assert.equal(params.get('am'), '3200.00');
    assert.equal(params.get('cu'), 'INR');
    assert.equal(params.get('tr'), 'TX000042');
    assert.equal(params.get('tn'), 'Booking TX-000042');
  });

  /**
   * The spec's "no partial payments" rule. It is enforced by construction -
   * the amount comes from the booking, and there is no parameter for a client
   * to send a different one - so the test that matters is that a client's
   * attempt to name an amount is ignored rather than honoured.
   */
  test('ignores any amount the caller tries to supply', () => {
    const booking = upiBooking();
    const intent = paymentService.buildIntent({ ...booking, amount: 1, requestedAmount: 1 });
    const params = new URLSearchParams(intent.intentUrl.split('?')[1]);
    assert.equal(params.get('am'), '3200.00');
    assert.equal(intent.amount, 3200);
  });

  test('prefers the VPA stored on the booking over the current configuration', () => {
    const booking = upiBooking();
    booking.payment.payeeVpa = 'older-account@okaxis';
    const params = new URLSearchParams(
      paymentService.buildIntent(booking).intentUrl.split('?')[1]
    );
    assert.equal(params.get('pa'), 'older-account@okaxis');
  });

  test('says a reference is needed, because nothing can confirm the transfer', () => {
    const intent = paymentService.buildIntent(upiBooking());
    assert.equal(intent.requiresReference, true);
  });

  test('refuses a cash booking', () => {
    assert.throws(
      () => paymentService.buildIntent(upiBooking({ paymentMethod: PAYMENT_METHOD.CASH })),
      (error) => error.code === 'PAYMENT_METHOD_NOT_ONLINE'
    );
  });

  test('refuses a booking that is already paid', () => {
    assert.throws(
      () => paymentService.buildIntent(upiBooking({ paymentStatus: PAYMENT_STATUS.PAID })),
      (error) => error.code === 'PAYMENT_ALREADY_PAID'
    );
  });

  test('refuses a cancelled booking', () => {
    assert.throws(
      () => paymentService.buildIntent(upiBooking({ bookingStatus: BOOKING_STATUS.CANCELLED })),
      (error) => error.code === 'BOOKING_CANCELLED'
    );
  });

  test('refuses a gateway booking, which does not use an intent', () => {
    const booking = upiBooking();
    booking.payment.gateway = 'razorpay';
    assert.throws(
      () => paymentService.buildIntent(booking),
      (error) => error.code === 'PAYMENT_GATEWAY_MISMATCH'
    );
  });
});

describe('the transaction reference', () => {
  test('accepts an NPCI twelve-digit UTR', () => {
    assert.equal(paymentService.isValidUpiReference('432199887766'), true);
  });

  /**
   * Deliberately permissive. Several bank apps print their own alphanumeric
   * reference rather than the UTR, and rejecting those would leave a customer
   * who has genuinely paid with no way to record it.
   */
  test('accepts an alphanumeric bank reference', () => {
    assert.equal(paymentService.isValidUpiReference('HDFCN52299X1'), true);
  });

  test('rejects something too short to look up', () => {
    assert.equal(paymentService.isValidUpiReference('123'), false);
  });

  test('rejects punctuation and spaces', () => {
    assert.equal(paymentService.isValidUpiReference('4321 9988 7766'), false);
    assert.equal(paymentService.isValidUpiReference(''), false);
    assert.equal(paymentService.isValidUpiReference(null), false);
  });
});

describe('a new payment starts unverified', () => {
  test('an online booking is marked UPI and not yet true', () => {
    const payment = paymentService.initialPayment({
      amount: 3200,
      currency: 'INR',
      currencySymbol: '₹',
      method: PAYMENT_METHOD.GPAY,
      bookingCode: 'TX-000042',
    });

    assert.equal(payment.gateway, 'upi');
    assert.equal(payment.payeeVpa, 'arun4315d29-2@okhdfcbank');
    assert.equal(payment.isTruePayment, false);
    assert.equal(payment.verifiedBy, null);
    assert.equal(payment.reference, 'TX000042');
  });

  test('a cash booking names no payee', () => {
    const payment = paymentService.initialPayment({
      amount: 3200,
      currency: 'INR',
      currencySymbol: '₹',
      method: PAYMENT_METHOD.CASH,
      bookingCode: 'TX-000043',
    });

    assert.equal(payment.gateway, null);
    assert.equal(payment.payeeVpa, null);
    assert.equal(payment.isTruePayment, false);
  });
});

describe('submitting a reference', () => {
  test('moves the payment to Awaiting Verification and no further', async () => {
    const booking = upiBooking();
    let written;

    // The clash check calls .select() on the query, so the stub returns a
    // thenable query object rather than a bare promise.
    Booking.findOne = () => ({ select: async () => null });
    Booking.findOneAndUpdate = async (_filter, update) => {
      written = update;
      return { ...booking, bookingCode: booking.bookingCode, paymentStatus: PAYMENT_STATUS.AWAITING_VERIFICATION };
    };

    await paymentService.submitReference({
      booking,
      customer: { _id: { toString: () => 'customer-id' }, fullName: 'Demo' },
      transactionId: '432199887766',
    });

    assert.equal(written.$set.paymentStatus, PAYMENT_STATUS.AWAITING_VERIFICATION);
    assert.equal(written.$set['payment.transactionId'], '432199887766');
    /**
     * The assertion this whole file exists for: a customer's claim must not
     * touch the proof flag, whatever else it writes.
     */
    assert.equal('payment.isTruePayment' in written.$set, false);
  });

  test('rejects a reference that is not plausible', async () => {
    await assert.rejects(
      paymentService.submitReference({
        booking: upiBooking(),
        customer: { _id: { toString: () => 'customer-id' } },
        transactionId: '12',
      }),
      (error) => error.code === 'PAYMENT_REFERENCE_INVALID'
    );
  });

  test('refuses to overwrite a payment that is already settled', async () => {
    await assert.rejects(
      paymentService.submitReference({
        booking: upiBooking({ paymentStatus: PAYMENT_STATUS.PAID }),
        customer: { _id: { toString: () => 'customer-id' } },
        transactionId: '432199887766',
      }),
      (error) => error.code === 'PAYMENT_ALREADY_PAID'
    );
  });
});

describe('administrator verification is what proves a payment', () => {
  test('verify sets isTruePayment and records who confirmed it', async () => {
    let written;
    Booking.findOneAndUpdate = async (_filter, update) => {
      written = update;
      return { bookingCode: 'TX-000042', payment: { transactionId: '432199887766' } };
    };

    await paymentService.verify({
      booking: upiBooking({ payment: { ...upiBooking().payment, transactionId: '432199887766' } }),
      admin: { _id: 'admin-id', name: 'Smoke Admin', username: 'smokeadmin' },
      note: 'Matched the bank credit.',
    });

    assert.equal(written.$set.paymentStatus, PAYMENT_STATUS.PAID);
    assert.equal(written.$set['payment.isTruePayment'], true);
    assert.equal(written.$set['payment.verifiedBy'], 'admin');
    assert.equal(written.$set['payment.verifiedByAdminName'], 'Smoke Admin');
  });

  test('rejecting a reference takes the proof back off', async () => {
    let written;
    Booking.findOneAndUpdate = async (_filter, update) => {
      written = update;
      return { bookingCode: 'TX-000042', payment: {} };
    };

    await paymentService.reject({
      booking: upiBooking({ paymentStatus: PAYMENT_STATUS.AWAITING_VERIFICATION }),
      admin: { _id: 'admin-id', username: 'smokeadmin' },
      reason: 'No matching credit.',
    });

    assert.equal(written.$set.paymentStatus, PAYMENT_STATUS.PENDING);
    assert.equal(written.$set['payment.isTruePayment'], false);
    assert.equal(written.$set['payment.verifiedBy'], null);
    // The old reference is freed so a corrected one can be submitted.
    assert.ok('payment.transactionId' in written.$unset);
  });
});

describe('the Completed and Confirm Paid acknowledgements', () => {
  test('are refused while the payment is unverified', async () => {
    await assert.rejects(
      paymentService.acknowledge({
        booking: upiBooking(),
        customer: { _id: { toString: () => 'customer-id' } },
        action: 'confirm_paid',
      }),
      (error) => error.code === 'PAYMENT_NOT_VERIFIED'
    );
  });

  test('record a timestamp once the payment is verified, and change no status', async () => {
    const booking = upiBooking({
      paymentStatus: PAYMENT_STATUS.PAID,
      payment: { ...upiBooking().payment, isTruePayment: true, verifiedBy: 'admin' },
    });

    let written;
    Booking.findOneAndUpdate = async (_filter, update) => {
      written = update;
      return { bookingCode: 'TX-000042' };
    };

    await paymentService.acknowledge({
      booking,
      customer: { _id: { toString: () => 'customer-id' }, fullName: 'Demo' },
      action: 'completed',
    });

    assert.equal(written.$set['payment.customerCompletedAt'] instanceof Date, true);
    // Closing a booking is the operator's decision, not the customer's.
    assert.equal('bookingStatus' in written.$set, false);
    assert.equal('paymentStatus' in written.$set, false);
  });

  test('a repeat tap returns the booking rather than failing', async () => {
    const booking = upiBooking({
      paymentStatus: PAYMENT_STATUS.PAID,
      payment: {
        ...upiBooking().payment,
        isTruePayment: true,
        customerConfirmedPaidAt: new Date(),
      },
    });

    // The compare-and-set does not match, because the field is already set.
    Booking.findOneAndUpdate = async () => null;
    Booking.findById = async () => ({
      bookingCode: 'TX-000042',
      customerId: { toString: () => 'customer-id' },
    });

    const result = await paymentService.acknowledge({
      booking,
      customer: { _id: { toString: () => 'customer-id' } },
      action: 'confirm_paid',
    });

    assert.equal(result.bookingCode, 'TX-000042');
  });
});
