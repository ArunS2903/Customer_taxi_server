'use strict';

const crypto = require('crypto');
const Booking = require('../models/Booking');
const ApiError = require('../utils/ApiError');
const logger = require('../config/logger');
const { env } = require('../config/env');
const {
  BOOKING_STATUS,
  PAYMENT_METHOD,
  PAYMENT_STATUS,
} = require('../constants/domain');

/**
 * New online payments use Razorpay orders. A client callback is never proof:
 * the callback signature is checked here, then the payment is fetched from
 * Razorpay and must be captured for this booking's exact amount before Paid is
 * written. The UPI-reference functions remain for historical bookings.
 */

/** Whether this deployment can offer GPay at all. */
function isGpayEnabled() {
  return Boolean(env.razorpay.keyId && env.razorpay.keySecret);
}

/** The payment methods a customer may actually choose right now. */
function offeredMethods() {
  return isGpayEnabled()
    ? [PAYMENT_METHOD.GPAY, PAYMENT_METHOD.CASH]
    : [PAYMENT_METHOD.CASH];
}

function razorpayMinorAmount(amount) {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw ApiError.conflict(
      'This booking has no amount to pay.',
      'PAYMENT_AMOUNT_INVALID'
    );
  }
  return Math.round(amount * 100);
}

async function razorpayRequest(path, { method = 'GET', body } = {}) {
  if (!isGpayEnabled()) {
    throw ApiError.conflict(
      'Online payment is not configured. Please choose Cash on Travel.',
      'GPAY_NOT_CONFIGURED'
    );
  }

  let response;
  try {
    response = await fetch(`https://api.razorpay.com/v1/${path}`, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(
          `${env.razorpay.keyId}:${env.razorpay.keySecret}`
        ).toString('base64')}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    logger.error(`Razorpay request failed for ${path}:`, error.message);
    throw ApiError.internal(
      'The payment provider is temporarily unavailable. Please try again.',
      'PAYMENT_PROVIDER_UNAVAILABLE'
    );
  }

  const responseText = await response.text();
  let data;
  try {
    data = responseText ? JSON.parse(responseText) : {};
  } catch (error) {
    logger.error(`Razorpay returned invalid JSON for ${path}:`, error.message);
    throw ApiError.internal(
      'The payment provider returned an invalid response.',
      'PAYMENT_PROVIDER_ERROR'
    );
  }

  if (!response.ok) {
    logger.error(
      `Razorpay request failed for ${path} (${response.status}):`,
      data.error?.code || 'unknown provider error'
    );
    throw ApiError.internal(
      'The payment provider could not process this request. Please try again.',
      'PAYMENT_PROVIDER_ERROR'
    );
  }

  return data;
}

function assertGpayBooking(booking) {
  if (booking.paymentMethod !== PAYMENT_METHOD.GPAY) {
    throw ApiError.badRequest(
      'This booking is not set to pay by GPay.',
      'PAYMENT_METHOD_NOT_ONLINE',
      { paymentMethod: booking.paymentMethod }
    );
  }
  if (booking.paymentStatus === PAYMENT_STATUS.REFUNDED) {
    throw ApiError.conflict('This booking has been refunded.', 'PAYMENT_REFUNDED');
  }
  if (booking.bookingStatus === BOOKING_STATUS.CANCELLED) {
    throw ApiError.conflict('A cancelled booking cannot be paid.', 'BOOKING_CANCELLED');
  }
}

/** Create or reuse the server-owned Razorpay order for a booking. */
async function createRazorpayOrder({ booking, customer }) {
  assertGpayBooking(booking);
  if (booking.paymentStatus === PAYMENT_STATUS.PAID) {
    throw ApiError.conflict('This booking is already paid.', 'PAYMENT_ALREADY_PAID');
  }

  const amount = booking.payment?.amount ?? booking.displayFare;
  const amountInMinorUnits = razorpayMinorAmount(amount);
  const currency = String(booking.payment?.currency || 'INR').toUpperCase();
  if (currency !== 'INR') {
    throw ApiError.conflict(
      'Razorpay payments are currently available only in INR.',
      'PAYMENT_CURRENCY_UNSUPPORTED'
    );
  }

  if (booking.payment?.razorpayOrderId) {
    return {
      orderId: booking.payment.razorpayOrderId,
      keyId: env.razorpay.keyId,
      amount: amountInMinorUnits,
      currency,
    };
  }

  const order = await razorpayRequest('orders', {
    method: 'POST',
    body: {
      amount: amountInMinorUnits,
      currency,
      receipt: String(booking.bookingCode).slice(0, 40),
      notes: {
        bookingId: booking._id.toString(),
        bookingCode: booking.bookingCode,
      },
    },
  });
  if (
    typeof order.id !== 'string' ||
    order.amount !== amountInMinorUnits ||
    String(order.currency).toUpperCase() !== currency
  ) {
    logger.error(`Razorpay returned an order that did not match booking ${booking.bookingCode}.`);
    throw ApiError.internal(
      'The payment provider returned an invalid order.',
      'PAYMENT_PROVIDER_ERROR'
    );
  }

  const updated = await Booking.findOneAndUpdate(
    {
      _id: booking._id,
      customerId: customer._id,
      paymentStatus: { $in: [PAYMENT_STATUS.PENDING, PAYMENT_STATUS.FAILED] },
      $or: [
        { 'payment.razorpayOrderId': null },
        { 'payment.razorpayOrderId': { $exists: false } },
      ],
    },
    {
      $set: {
        'payment.gateway': 'razorpay',
        'payment.razorpayOrderId': order.id,
      },
    },
    { new: true }
  );

  if (updated) {
    return {
      orderId: order.id,
      keyId: env.razorpay.keyId,
      amount: amountInMinorUnits,
      currency,
    };
  }

  const current = await Booking.findById(booking._id);
  if (current) {
    assertGpayBooking(current);
    if (current.paymentStatus === PAYMENT_STATUS.PAID) {
      throw ApiError.conflict('This booking is already paid.', 'PAYMENT_ALREADY_PAID');
    }
  }
  if (
    current?.customerId.toString() === customer._id.toString() &&
    current.payment?.razorpayOrderId
  ) {
    return {
      orderId: current.payment.razorpayOrderId,
      keyId: env.razorpay.keyId,
      amount: amountInMinorUnits,
      currency,
    };
  }

  throw ApiError.conflict(
    'This payment changed while the order was being created. Refresh the booking and try again.',
    'PAYMENT_STATE_CHANGED'
  );
}

/**
 * Verify a Razorpay checkout response, then independently query Razorpay for
 * the captured payment. Only provider-confirmed captures can move to Paid.
 */
async function verifyRazorpayPayment({
  booking,
  customer,
  orderId,
  paymentId,
  signature,
}) {
  if (booking.paymentMethod !== PAYMENT_METHOD.GPAY) {
    throw ApiError.badRequest(
      'This booking is not set to pay by GPay.',
      'PAYMENT_METHOD_NOT_ONLINE',
      { paymentMethod: booking.paymentMethod }
    );
  }
  if (booking.paymentStatus === PAYMENT_STATUS.PAID) {
    if (booking.payment?.razorpayPaymentId === paymentId) return booking;
    throw ApiError.conflict('This booking is already paid.', 'PAYMENT_ALREADY_PAID');
  }
  assertGpayBooking(booking);

  if (!booking.payment?.razorpayOrderId || booking.payment.razorpayOrderId !== orderId) {
    throw ApiError.badRequest(
      'The payment order does not belong to this booking.',
      'PAYMENT_ORDER_MISMATCH'
    );
  }

  const expectedSignature = crypto
    .createHmac('sha256', env.razorpay.keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest();
  const receivedSignature = Buffer.from(signature, 'hex');
  if (
    receivedSignature.length !== expectedSignature.length ||
    !crypto.timingSafeEqual(receivedSignature, expectedSignature)
  ) {
    throw ApiError.badRequest(
      'The payment signature could not be verified.',
      'PAYMENT_SIGNATURE_INVALID'
    );
  }

  const providerPayment = await razorpayRequest(
    `payments/${encodeURIComponent(paymentId)}`
  );
  const expectedAmount = razorpayMinorAmount(booking.payment?.amount ?? booking.displayFare);
  const expectedCurrency = String(booking.payment?.currency || 'INR').toUpperCase();
  if (
    providerPayment.order_id !== orderId ||
    providerPayment.amount !== expectedAmount ||
    String(providerPayment.currency).toUpperCase() !== expectedCurrency
  ) {
    throw ApiError.conflict(
      'The payment does not match this booking and cannot be confirmed.',
      'PAYMENT_DETAILS_MISMATCH'
    );
  }
  if (providerPayment.status !== 'captured' || providerPayment.captured !== true) {
    throw ApiError.conflict(
      'The payment has not been captured by the provider yet. Refresh and check again shortly.',
      'PAYMENT_NOT_CAPTURED'
    );
  }

  const now = new Date();
  let updated;
  try {
    updated = await Booking.findOneAndUpdate(
      {
        _id: booking._id,
        customerId: customer._id,
        'payment.razorpayOrderId': orderId,
        paymentMethod: PAYMENT_METHOD.GPAY,
        bookingStatus: { $ne: BOOKING_STATUS.CANCELLED },
        paymentStatus: { $in: [PAYMENT_STATUS.PENDING, PAYMENT_STATUS.FAILED] },
      },
      {
        $set: {
          paymentStatus: PAYMENT_STATUS.PAID,
          'payment.razorpayPaymentId': paymentId,
          'payment.transactionId': paymentId,
          'payment.verifiedAt': now,
          'payment.verifiedByAdminId': null,
          'payment.verifiedByAdminName': 'Razorpay',
          'payment.rejectionReason': null,
        },
        $push: {
          'payment.history': {
            status: PAYMENT_STATUS.PAID,
            at: now,
            byRole: 'system',
            byName: 'Razorpay',
            note: `Captured payment ${paymentId} verified by the provider.`,
          },
        },
      },
      { new: true }
    );
  } catch (error) {
    if (error.code === 11000) {
      throw ApiError.conflict(
        'This provider transaction is already recorded against another booking.',
        'TRANSACTION_ALREADY_USED'
      );
    }
    throw error;
  }

  if (!updated) {
    const current = await Booking.findById(booking._id);
    if (current?.paymentStatus === PAYMENT_STATUS.PAID &&
        current.payment?.razorpayPaymentId === paymentId) {
      return current;
    }
    throw ApiError.conflict(
      'This payment changed while it was being verified. Refresh the booking.',
      'PAYMENT_STATE_CHANGED'
    );
  }

  logger.info(`Razorpay captured payment ${paymentId} verified for ${updated.bookingCode}.`);
  return updated;
}

/**
 * Our reference for a booking's payment, placed in the UPI `tr` field so a line
 * on a bank statement can be traced back to a booking.
 *
 * Derived from the booking code rather than random, because its whole job is to
 * be recognisable to a human reconciling payments. UPI implementations are
 * fussy about this field, so it is reduced to plain alphanumerics.
 */
function referenceFor(booking) {
  return String(booking.bookingCode || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

/**
 * Builds the UPI intent URLs for a booking.
 *
 * Two URLs are returned on purpose. `intentUrl` is the standard `upi://pay`,
 * which Android offers to every installed UPI app; `gpayUrl` is Google Pay's
 * own scheme, which opens GPay directly and is what the spec asks for. A client
 * should try the GPay one and fall back, because a device without GPay cannot
 * open it at all.
 *
 * The amount is formatted to two decimals because UPI rejects anything else,
 * and the note is kept short - several apps silently truncate it.
 */
function buildIntent(booking) {
  if (booking.payment?.gateway === 'razorpay') {
    throw ApiError.badRequest(
      'This booking uses Razorpay checkout, not a direct UPI intent.',
      'PAYMENT_GATEWAY_MISMATCH'
    );
  }
  if (!env.upi.payeeVpa) {
    throw ApiError.conflict(
      'Online payment is not configured. Please choose Cash on Travel.',
      'GPAY_NOT_CONFIGURED'
    );
  }

  const amount = booking.payment?.amount ?? booking.displayFare;

  if (!Number.isFinite(amount) || amount <= 0) {
    throw ApiError.conflict(
      'This booking has no amount to pay.',
      'PAYMENT_AMOUNT_INVALID'
    );
  }

  const reference = referenceFor(booking);
  const payeeName = env.upi.payeeName || env.upi.payeeVpa;

  const params = new URLSearchParams({
    pa: env.upi.payeeVpa,
    pn: payeeName,
    am: amount.toFixed(2),
    cu: env.upi.currency || 'INR',
    tn: `Booking ${booking.bookingCode}`.slice(0, 50),
    tr: reference,
  });

  if (env.upi.merchantCode) params.set('mc', env.upi.merchantCode);

  const query = params.toString();

  return {
    intentUrl: `upi://pay?${query}`,
    // Google Pay's own scheme. Same parameters, different host.
    gpayUrl: `tez://upi/pay?${query}`,
    payeeVpa: env.upi.payeeVpa,
    payeeName,
    amount,
    currency: env.upi.currency || 'INR',
    currencySymbol: booking.payment?.currencySymbol || '₹',
    reference,
  };
}

/**
 * The payment sub-document for a brand-new booking.
 *
 * Always starts at Pending, whichever method was chosen. GPay is verified
 * through Razorpay after checkout, and cash stays Pending until confirmed.
 */
function initialPayment({ amount, currency, currencySymbol, method, bookingCode }) {
  const payeeKnown = method === PAYMENT_METHOD.GPAY && Boolean(env.upi.payeeVpa);

  return {
    amount,
    currency,
    currencySymbol,
    gateway: method === PAYMENT_METHOD.GPAY && isGpayEnabled() ? 'razorpay' : null,
    payeeVpa: payeeKnown ? env.upi.payeeVpa : null,
    payeeName: payeeKnown ? env.upi.payeeName || env.upi.payeeVpa : null,
    reference: String(bookingCode || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase() || null,
    transactionSubmittedAt: null,
    history: [
      {
        status: PAYMENT_STATUS.PENDING,
        at: new Date(),
        byRole: 'customer',
        note:
          method === PAYMENT_METHOD.CASH
            ? 'Cash on travel - to be collected on arrival.'
            : 'Awaiting payment by GPay.',
      },
    ],
  };
}

/**
 * Records the customer's claim that they have paid, with the UTR from their
 * GPay receipt.
 *
 * Moves the booking to `Awaiting Verification` and no further. The compare-and-
 * set on `paymentStatus` is what stops a second submission overwriting a
 * reference an admin has already verified - without it, a customer could
 * replace the UTR on a settled booking.
 */
async function submitReference({ booking, customer, transactionId }) {
  if (booking.paymentMethod !== PAYMENT_METHOD.GPAY) {
    throw ApiError.badRequest(
      'This booking is set to pay by cash on travel, so there is no transaction to record.',
      'PAYMENT_METHOD_NOT_ONLINE',
      { paymentMethod: booking.paymentMethod }
    );
  }

  if (booking.paymentStatus === PAYMENT_STATUS.PAID) {
    throw ApiError.conflict(
      'This booking is already paid.',
      'PAYMENT_ALREADY_PAID'
    );
  }

  if (booking.paymentStatus === PAYMENT_STATUS.REFUNDED) {
    throw ApiError.conflict(
      'This booking has been refunded.',
      'PAYMENT_REFUNDED'
    );
  }

  if (booking.payment?.gateway === 'razorpay') {
    throw ApiError.badRequest(
      'Razorpay payments must be verified by the payment provider.',
      'PAYMENT_GATEWAY_VERIFICATION_REQUIRED'
    );
  }

  const reference = String(transactionId).trim().toUpperCase();
  const now = new Date();

  /**
   * One bank transaction settles one booking. Checked here for a message that
   * names the problem; the unique sparse index on `payment.transactionId` is
   * what actually guarantees it against a concurrent submission.
   */
  const clash = await Booking.findOne({
    'payment.transactionId': reference,
    _id: { $ne: booking._id },
  }).select('bookingCode');

  if (clash) {
    throw ApiError.conflict(
      `Transaction ${reference} is already recorded against booking ${clash.bookingCode}. Check the reference on your GPay receipt.`,
      'TRANSACTION_ALREADY_USED',
      { field: 'transactionId', bookingCode: clash.bookingCode }
    );
  }

  let updated;
  try {
    updated = await Booking.findOneAndUpdate(
      {
        _id: booking._id,
        customerId: customer._id,
        // Guard: only a payment that is still outstanding may be claimed.
        paymentStatus: {
          $in: [
            PAYMENT_STATUS.PENDING,
            PAYMENT_STATUS.AWAITING_VERIFICATION,
            PAYMENT_STATUS.FAILED,
          ],
        },
      },
      {
        $set: {
          paymentStatus: PAYMENT_STATUS.AWAITING_VERIFICATION,
          'payment.transactionId': reference,
          'payment.transactionSubmittedAt': now,
          // A fresh claim clears the last rejection's reason, but not the count.
          'payment.rejectionReason': null,
          'payment.rejectedAt': null,
        },
        $push: {
          'payment.history': {
            status: PAYMENT_STATUS.AWAITING_VERIFICATION,
            at: now,
            byRole: 'customer',
            byId: customer._id.toString(),
            byName: customer.fullName || null,
            note: `Customer submitted reference ${reference}.`,
          },
        },
      },
      { new: true }
    );
  } catch (err) {
    if (err.code === 11000) {
      throw ApiError.conflict(
        `Transaction ${reference} is already recorded against another booking.`,
        'TRANSACTION_ALREADY_USED',
        { field: 'transactionId' }
      );
    }
    throw err;
  }

  if (!updated) {
    const current = await Booking.findById(booking._id).select('paymentStatus');
    throw ApiError.conflict(
      current
        ? `This payment is now "${current.paymentStatus}" and cannot be changed. Pull to refresh.`
        : 'This booking no longer exists.',
      'PAYMENT_STATE_CHANGED',
      { paymentStatus: current?.paymentStatus || null }
    );
  }

  logger.info(
    `Payment reference ${reference} submitted for ${updated.bookingCode} - awaiting admin verification.`
  );

  return updated;
}

/**
 * Manually confirms a legacy direct-UPI payment after checking the bank credit.
 *
 * `admin` is required for the audit trail on this legacy manual-verification
 * path. New Razorpay payments use verifyRazorpayPayment instead.
 */
async function verify({ booking, admin, note }) {
  if (booking.paymentStatus === PAYMENT_STATUS.PAID) {
    throw ApiError.conflict('This payment is already verified.', 'PAYMENT_ALREADY_PAID');
  }

  if (booking.payment?.gateway === 'razorpay') {
    throw ApiError.badRequest(
      'Razorpay payments must be verified by the payment provider.',
      'PAYMENT_GATEWAY_VERIFICATION_REQUIRED'
    );
  }

  if (booking.paymentMethod === PAYMENT_METHOD.GPAY && !booking.payment?.transactionId) {
    throw ApiError.badRequest(
      'There is no transaction reference to verify yet. The customer has not submitted one.',
      'PAYMENT_REFERENCE_MISSING'
    );
  }

  const now = new Date();

  const updated = await Booking.findOneAndUpdate(
    {
      _id: booking._id,
      paymentStatus: { $ne: PAYMENT_STATUS.PAID },
    },
    {
      $set: {
        paymentStatus: PAYMENT_STATUS.PAID,
        'payment.verifiedAt': now,
        'payment.verifiedByAdminId': admin._id,
        'payment.verifiedByAdminName': admin.name || admin.username || null,
        'payment.rejectionReason': null,
      },
      $push: {
        'payment.history': {
          status: PAYMENT_STATUS.PAID,
          at: now,
          byRole: 'admin',
          byId: admin._id.toString(),
          byName: admin.name || admin.username || null,
          note: note || `Verified against reference ${booking.payment?.transactionId || 'n/a'}.`,
        },
      },
    },
    { new: true }
  );

  if (!updated) {
    throw ApiError.conflict(
      'This payment was verified by someone else a moment ago.',
      'PAYMENT_ALREADY_PAID'
    );
  }

  logger.info(
    `Payment for ${updated.bookingCode} verified as PAID by ${admin.username} ` +
      `(${updated.payment?.transactionId || 'no reference'})`
  );

  return updated;
}

/**
 * Turns down a reference that did not match a credit, and puts the payment back
 * to Pending so the customer can try again.
 *
 * The old reference is cleared rather than kept: leaving it in place would mean
 * a UTR that was never honoured sitting in the unique index, blocking the
 * customer from submitting the correct one later.
 */
async function reject({ booking, admin, reason }) {
  if (booking.paymentStatus === PAYMENT_STATUS.PAID) {
    throw ApiError.conflict(
      'This payment is already verified. Refund it instead of rejecting it.',
      'PAYMENT_ALREADY_PAID'
    );
  }

  const now = new Date();
  const previous = booking.payment?.transactionId || null;

  const updated = await Booking.findOneAndUpdate(
    { _id: booking._id, paymentStatus: { $ne: PAYMENT_STATUS.PAID } },
    {
      $set: {
        paymentStatus: PAYMENT_STATUS.PENDING,
        'payment.rejectedAt': now,
        'payment.rejectionReason': reason,
        'payment.transactionSubmittedAt': null,
      },
      // Frees the reference so a corrected one can be submitted.
      $unset: { 'payment.transactionId': '' },
      $inc: { 'payment.rejectionCount': 1 },
      $push: {
        'payment.history': {
          status: PAYMENT_STATUS.PENDING,
          at: now,
          byRole: 'admin',
          byId: admin._id.toString(),
          byName: admin.name || admin.username || null,
          note: previous ? `Rejected reference ${previous}: ${reason}` : `Rejected: ${reason}`,
        },
      },
    },
    { new: true }
  );

  if (!updated) {
    throw ApiError.conflict('This payment has already been settled.', 'PAYMENT_ALREADY_PAID');
  }

  logger.info(
    `Payment reference ${previous || 'n/a'} for ${updated.bookingCode} rejected by ${admin.username}: ${reason}`
  );

  return updated;
}

/** Records cash taken on arrival from the admin panel. */
async function markCashCollected({ booking, admin, note }) {
  if (booking.paymentStatus === PAYMENT_STATUS.PAID) {
    throw ApiError.conflict('This booking is already paid.', 'PAYMENT_ALREADY_PAID');
  }
  if (booking.paymentMethod !== PAYMENT_METHOD.CASH) {
    throw ApiError.badRequest(
      'Cash can be collected only for a cash-on-travel booking.',
      'PAYMENT_METHOD_NOT_CASH'
    );
  }

  const now = new Date();

  const updated = await Booking.findOneAndUpdate(
    { _id: booking._id, paymentStatus: { $ne: PAYMENT_STATUS.PAID } },
    {
      $set: {
        paymentStatus: PAYMENT_STATUS.PAID,
        'payment.collectedAt': now,
        'payment.verifiedAt': now,
        'payment.verifiedByAdminId': admin._id,
        'payment.verifiedByAdminName': admin.name || admin.username || null,
      },
      $push: {
        'payment.history': {
          status: PAYMENT_STATUS.PAID,
          at: now,
          byRole: 'admin',
          byId: admin._id.toString(),
          byName: admin.name || admin.username || null,
          note: note || 'Cash collected.',
        },
      },
    },
    { new: true }
  );

  if (!updated) {
    throw ApiError.conflict('This booking is already paid.', 'PAYMENT_ALREADY_PAID');
  }

  logger.info(`Cash collected for ${updated.bookingCode}, recorded by ${admin.username}`);

  return updated;
}

/** Customer confirmation is allowed only for completed cash bookings. */
async function confirmCashPaid({ booking, customer }) {
  if (booking.paymentMethod !== PAYMENT_METHOD.CASH) {
    throw ApiError.badRequest(
      'This booking is not set to pay by cash on travel.',
      'PAYMENT_METHOD_NOT_CASH'
    );
  }
  if (booking.bookingStatus !== BOOKING_STATUS.COMPLETED) {
    throw ApiError.conflict(
      'Cash payment can be confirmed after the travel is completed.',
      'TRAVEL_NOT_COMPLETED'
    );
  }
  if (booking.paymentStatus === PAYMENT_STATUS.PAID) {
    throw ApiError.conflict('This booking is already paid.', 'PAYMENT_ALREADY_PAID');
  }

  const now = new Date();
  const updated = await Booking.findOneAndUpdate(
    {
      _id: booking._id,
      customerId: customer._id,
      bookingStatus: BOOKING_STATUS.COMPLETED,
      paymentMethod: PAYMENT_METHOD.CASH,
      paymentStatus: { $in: [PAYMENT_STATUS.PENDING, PAYMENT_STATUS.FAILED] },
    },
    {
      $set: {
        paymentStatus: PAYMENT_STATUS.PAID,
        'payment.collectedAt': now,
        'payment.verifiedAt': now,
        'payment.verifiedByAdminId': null,
        'payment.verifiedByAdminName': null,
      },
      $push: {
        'payment.history': {
          status: PAYMENT_STATUS.PAID,
          at: now,
          byRole: 'customer',
          byId: customer._id.toString(),
          byName: customer.fullName || null,
          note: 'Customer confirmed cash paid after travel completion.',
        },
      },
    },
    { new: true }
  );

  if (!updated) {
    throw ApiError.conflict(
      'This payment changed while it was being confirmed. Refresh the booking.',
      'PAYMENT_STATE_CHANGED'
    );
  }

  logger.info(`Cash payment for ${updated.bookingCode} confirmed by its customer.`);
  return updated;
}

module.exports = {
  isGpayEnabled,
  offeredMethods,
  razorpayMinorAmount,
  createRazorpayOrder,
  verifyRazorpayPayment,
  referenceFor,
  buildIntent,
  initialPayment,
  submitReference,
  verify,
  reject,
  markCashCollected,
  confirmCashPaid,
};
