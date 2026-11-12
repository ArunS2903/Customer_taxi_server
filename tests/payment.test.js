'use strict';

process.env.RAZORPAY_KEY_ID = 'rzp_test_key';
process.env.RAZORPAY_KEY_SECRET = 'test-secret';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { afterEach, test } = require('node:test');
const Booking = require('../src/models/Booking');
const paymentService = require('../src/services/payment.service');
const { BOOKING_STATUS, PAYMENT_METHOD, PAYMENT_STATUS } = require('../src/constants/domain');

const originalFetch = global.fetch;
const originalFindOneAndUpdate = Booking.findOneAndUpdate;
const originalFindById = Booking.findById;

afterEach(() => {
  global.fetch = originalFetch;
  Booking.findOneAndUpdate = originalFindOneAndUpdate;
  Booking.findById = originalFindById;
});

function razorpaySignature(orderId, paymentId) {
  return crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');
}

function gpayBooking(overrides = {}) {
  return {
    _id: 'booking-id',
    customerId: 'customer-id',
    bookingCode: 'TX-000001',
    bookingStatus: BOOKING_STATUS.PENDING,
    paymentMethod: PAYMENT_METHOD.GPAY,
    paymentStatus: PAYMENT_STATUS.PENDING,
    payment: {
      amount: 123.45,
      currency: 'INR',
      gateway: 'razorpay',
      razorpayOrderId: 'order_123',
    },
    ...overrides,
  };
}

test('creates a Razorpay order using the server-stored booking amount', async () => {
  const booking = gpayBooking({
    payment: {
      amount: 123.45,
      currency: 'INR',
      gateway: 'razorpay',
      razorpayOrderId: null,
    },
  });
  let orderRequest;
  Booking.findOneAndUpdate = async (_filter, update) => {
    assert.equal(update.$set['payment.razorpayOrderId'], 'order_new');
    assert.equal(update.$set['payment.gateway'], 'razorpay');
    return booking;
  };
  global.fetch = async (url, options) => {
    orderRequest = { url, body: JSON.parse(options.body) };
    return {
      ok: true,
      text: async () =>
        JSON.stringify({ id: 'order_new', amount: 12345, currency: 'INR' }),
    };
  };

  const order = await paymentService.createRazorpayOrder({
    booking,
    customer: { _id: 'customer-id' },
  });

  assert.equal(orderRequest.url, 'https://api.razorpay.com/v1/orders');
  assert.equal(orderRequest.body.amount, 12345);
  assert.equal(orderRequest.body.currency, 'INR');
  assert.equal(order.orderId, 'order_new');
  assert.equal(order.keyId, process.env.RAZORPAY_KEY_ID);
});

test('marks GPay paid only after the backend confirms a matching captured payment', async () => {
  const booking = gpayBooking();
  const paymentId = 'pay_123';
  let savedUpdate;
  let providerUrl;

  global.fetch = async (url) => {
    providerUrl = url;
    return {
      ok: true,
      text: async () =>
        JSON.stringify({
          order_id: 'order_123',
          amount: 12345,
          currency: 'INR',
          status: 'captured',
          captured: true,
        }),
    };
  };
  Booking.findOneAndUpdate = async (_filter, update) => {
    savedUpdate = update;
    return { ...booking, paymentStatus: PAYMENT_STATUS.PAID };
  };

  const result = await paymentService.verifyRazorpayPayment({
    booking,
    customer: { _id: 'customer-id' },
    orderId: 'order_123',
    paymentId,
    signature: razorpaySignature('order_123', paymentId),
  });

  assert.equal(providerUrl, 'https://api.razorpay.com/v1/payments/pay_123');
  assert.equal(result.paymentStatus, PAYMENT_STATUS.PAID);
  assert.equal(savedUpdate.$set.paymentStatus, PAYMENT_STATUS.PAID);
  assert.equal(savedUpdate.$set['payment.transactionId'], paymentId);
  assert.equal(savedUpdate.$push['payment.history'].byRole, 'system');
});

test('does not contact the provider or update a booking for an invalid signature', async () => {
  let didContactProvider = false;
  let didUpdateBooking = false;
  global.fetch = async () => {
    didContactProvider = true;
    throw new Error('unexpected provider call');
  };
  Booking.findOneAndUpdate = async () => {
    didUpdateBooking = true;
  };

  await assert.rejects(
    paymentService.verifyRazorpayPayment({
      booking: gpayBooking(),
      customer: { _id: 'customer-id' },
      orderId: 'order_123',
      paymentId: 'pay_123',
      signature: '0'.repeat(64),
    }),
    { code: 'PAYMENT_SIGNATURE_INVALID' }
  );
  assert.equal(didContactProvider, false);
  assert.equal(didUpdateBooking, false);
});

test('does not mark an authorized but uncaptured provider payment as paid', async () => {
  let didUpdateBooking = false;
  global.fetch = async () => ({
    ok: true,
    text: async () =>
      JSON.stringify({
        order_id: 'order_123',
        amount: 12345,
        currency: 'INR',
        status: 'authorized',
        captured: false,
      }),
  });
  Booking.findOneAndUpdate = async () => {
    didUpdateBooking = true;
  };

  await assert.rejects(
    paymentService.verifyRazorpayPayment({
      booking: gpayBooking(),
      customer: { _id: 'customer-id' },
      orderId: 'order_123',
      paymentId: 'pay_123',
      signature: razorpaySignature('order_123', 'pay_123'),
    }),
    { code: 'PAYMENT_NOT_CAPTURED' }
  );
  assert.equal(didUpdateBooking, false);
});

test('confirms cash paid only for a completed cash booking', async () => {
  const booking = {
    _id: 'booking-id',
    bookingCode: 'TX-000002',
    bookingStatus: BOOKING_STATUS.COMPLETED,
    paymentMethod: PAYMENT_METHOD.CASH,
    paymentStatus: PAYMENT_STATUS.PENDING,
    payment: {},
  };
  let savedUpdate;
  Booking.findOneAndUpdate = async (filter, update) => {
    assert.equal(filter.bookingStatus, BOOKING_STATUS.COMPLETED);
    assert.equal(filter.paymentMethod, PAYMENT_METHOD.CASH);
    savedUpdate = update;
    return { ...booking, paymentStatus: PAYMENT_STATUS.PAID };
  };

  const result = await paymentService.confirmCashPaid({
    booking,
    customer: { _id: 'customer-id', fullName: 'Customer' },
  });

  assert.equal(result.paymentStatus, PAYMENT_STATUS.PAID);
  assert.equal(savedUpdate.$push['payment.history'].byRole, 'customer');
});

test('rejects cash confirmation before travel completion', async () => {
  let didUpdateBooking = false;
  Booking.findOneAndUpdate = async () => {
    didUpdateBooking = true;
  };

  await assert.rejects(
    paymentService.confirmCashPaid({
      booking: {
        bookingStatus: BOOKING_STATUS.IN_PROGRESS,
        paymentMethod: PAYMENT_METHOD.CASH,
        paymentStatus: PAYMENT_STATUS.PENDING,
      },
      customer: { _id: 'customer-id' },
    }),
    { code: 'TRAVEL_NOT_COMPLETED' }
  );
  assert.equal(didUpdateBooking, false);
});

test('does not allow a new Razorpay booking through legacy reference verification', async () => {
  await assert.rejects(
    paymentService.submitReference({
      booking: gpayBooking(),
      customer: { _id: 'customer-id' },
      transactionId: '123456789012',
    }),
    { code: 'PAYMENT_GATEWAY_VERIFICATION_REQUIRED' }
  );
  await assert.rejects(
    paymentService.verify({
      booking: gpayBooking(),
      admin: { _id: 'admin-id', username: 'admin' },
    }),
    { code: 'PAYMENT_GATEWAY_VERIFICATION_REQUIRED' }
  );
  await assert.rejects(
    paymentService.markCashCollected({
      booking: gpayBooking(),
      admin: { _id: 'admin-id', username: 'admin' },
    }),
    { code: 'PAYMENT_METHOD_NOT_CASH' }
  );
});
