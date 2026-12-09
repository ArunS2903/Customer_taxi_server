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
 * Online payment, in two modes, and the one rule they share.
 *
 * `razorpay` - a gateway checkout. A client callback is never proof: the
 * callback signature is checked here, then the payment is fetched back from
 * Razorpay and must be captured, for this booking, for the exact amount,
 * before Paid is written.
 *
 * `upi` - a direct intent into the operator's own UPI ID (UPI_PAYEE_VPA). The
 * customer pays the full amount in one transaction from whichever UPI app they
 * have, then hands back the UTR from their receipt. This mode collects money
 * perfectly well and verifies nothing: a personal or sole-proprietor VPA has
 * no status API to call, so the UTR is a claim, and an administrator confirms
 * it against the bank credit.
 *
 * The shared rule: `payment.isTruePayment` is written by exactly two things -
 * a provider-confirmed capture, or an administrator's confirmation (including
 * cash taken in hand). A customer's own claim moves the booking to Awaiting
 * Verification and no further. Everything the app gates on verified payment
 * reads that flag, so there is one place to be right about.
 */

/** Razorpay checkout, which can confirm its own payments. */
function isRazorpayEnabled() {
  return Boolean(env.razorpay.keyId && env.razorpay.keySecret);
}

/** A direct UPI ID to collect into, which cannot. */
function isDirectUpiEnabled() {
  return Boolean(env.upi.payeeVpa);
}

/** Whether online payment can be offered at all, by either route. */
function isGpayEnabled() {
  return isRazorpayEnabled() || isDirectUpiEnabled();
}

/**
 * Which online route a new booking would use. Razorpay wins where both are
 * configured, because a payment it can verify by itself is strictly better
 * than one that needs an administrator.
 */
function onlineMode() {
  if (isRazorpayEnabled()) return 'razorpay';
  if (isDirectUpiEnabled()) return 'upi';
  return null;
}

/** The payment methods a customer may actually choose right now. */
function offeredMethods() {
  return isGpayEnabled()
    ? [PAYMENT_METHOD.GPAY, PAYMENT_METHOD.CASH]
    : [PAYMENT_METHOD.CASH];
}

/**
 * The payee a direct-UPI customer is paying, for the app's payment sheet.
 * Null when this deployment has no UPI ID configured.
 */
function upiPayee() {
  if (!isDirectUpiEnabled()) return null;
  return {
    vpa: env.upi.payeeVpa,
    name: env.upi.payeeName || env.brand.appName,
  };
}

/**
 * Does this string look like a UPI transaction reference?
 *
 * A sanity check and nothing more - see the note on `upi.referencePattern` in
 * config/env.js for why it is deliberately permissive. Nothing is marked paid
 * because this returned true.
 */
function isValidUpiReference(value) {
  try {
    return new RegExp(env.upi.referencePattern).test(String(value || '').trim());
  } catch {
    // A malformed pattern in the environment must not reject every payment.
    return /^[A-Za-z0-9]{6,30}$/.test(String(value || '').trim());
  }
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
  if (!isRazorpayEnabled()) {
    throw ApiError.conflict(
      'Card and wallet checkout is not configured on this server.',
      'RAZORPAY_NOT_CONFIGURED'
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
      paymentStatus: {
        $in: [PAYMENT_STATUS.UNPAID, PAYMENT_STATUS.PENDING, PAYMENT_STATUS.FAILED],
      },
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
        paymentStatus: {
          $in: [PAYMENT_STATUS.UNPAID, PAYMENT_STATUS.PENDING, PAYMENT_STATUS.FAILED],
        },
      },
      {
        $set: {
          // Gateway signature & capture verified; payment remains Awaiting Verification
          // until the admin explicitly marks it Paid.
          paymentStatus: PAYMENT_STATUS.AWAITING_VERIFICATION,
          'payment.razorpayPaymentId': paymentId,
          'payment.transactionId': paymentId,
          'payment.transactionSubmittedAt': now,
          'payment.isTruePayment': false,
          'payment.rejectionReason': null,
        },
        $push: {
          'payment.history': {
            status: PAYMENT_STATUS.AWAITING_VERIFICATION,
            at: now,
            byRole: 'system',
            byName: 'Razorpay',
            note: `Captured payment ${paymentId} verified; awaiting admin Paid confirmation.`,
          },
        },
      },
      { new: true }
    );
  } catch (err) {
    if (err.code === 11000) {
      throw ApiError.conflict(
        'This provider transaction is already recorded against another booking.',
        'TRANSACTION_ALREADY_USED'
      );
    }
    throw err;
  }

  if (!updated) {
    const current = await Booking.findById(booking._id);
    if (current?.paymentStatus === PAYMENT_STATUS.AWAITING_VERIFICATION &&
        current.payment?.razorpayPaymentId === paymentId) {
      return current;
    }
    if (current?.paymentStatus === PAYMENT_STATUS.PAID &&
        current.payment?.razorpayPaymentId === paymentId) {
      return current;
    }
    throw ApiError.conflict(
      'This payment changed while it was being verified. Refresh the booking.',
      'PAYMENT_STATE_CHANGED'
    );
  }

  logger.info(`Razorpay captured payment ${paymentId} recorded for ${updated.bookingCode} - awaiting admin confirmation.`);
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
      'This booking uses gateway checkout, not a direct UPI intent.',
      'PAYMENT_GATEWAY_MISMATCH'
    );
  }
  if (booking.paymentMethod !== PAYMENT_METHOD.GPAY) {
    throw ApiError.badRequest(
      'This booking is set to pay by cash, so there is nothing to pay online.',
      'PAYMENT_METHOD_NOT_ONLINE',
      { paymentMethod: booking.paymentMethod }
    );
  }
  if (booking.paymentStatus === PAYMENT_STATUS.PAID) {
    throw ApiError.conflict('This booking is already paid.', 'PAYMENT_ALREADY_PAID');
  }
  if (booking.bookingStatus === BOOKING_STATUS.CANCELLED) {
    throw ApiError.conflict('A cancelled booking cannot be paid.', 'BOOKING_CANCELLED');
  }

  // The VPA stored on the booking wins over the current configuration: a
  // customer part-way through paying must not be redirected to a different
  // account because the operator changed theirs this morning.
  const payeeVpa = booking.payment?.payeeVpa || env.upi.payeeVpa;
  if (!payeeVpa) {
    throw ApiError.conflict(
      'Online payment is not configured. Please choose Cash on Pay.',
      'GPAY_NOT_CONFIGURED'
    );
  }

  /**
   * The full outstanding amount, always, and never a figure from the client.
   *
   * Partial payment is refused by construction rather than by validation:
   * there is no parameter here for a customer to put a smaller number in, and
   * `am` is locked by the `tn`/`tr` pair that identifies the booking. A UPI app
   * will let a determined customer edit the amount on some handsets, which is
   * exactly why settlement is checked against this figure before anything is
   * marked paid - see `submitReference` and `verify`.
   */
  const amount = booking.payment?.amount ?? booking.displayFare;

  if (!Number.isFinite(amount) || amount <= 0) {
    throw ApiError.conflict(
      'This booking has no amount to pay.',
      'PAYMENT_AMOUNT_INVALID'
    );
  }

  const reference = referenceFor(booking);
  const payeeName = booking.payment?.payeeName || env.upi.payeeName || env.brand.appName;

  const params = new URLSearchParams({
    pa: payeeVpa,
    pn: payeeName,
    am: amount.toFixed(2),
    cu: env.upi.currency || 'INR',
    tn: `Booking ${booking.bookingCode}`.slice(0, 50),
    tr: reference,
  });

  if (env.upi.merchantCode) params.set('mc', env.upi.merchantCode);

  const query = params.toString();

  return {
    /**
     * The standard intent. Android offers it to every installed UPI app, which
     * is what the customer wants: the operator's UPI ID accepts money from any
     * of them, and insisting on one would turn away anyone who uses another.
     */
    intentUrl: `upi://pay?${query}`,
    // App-specific schemes, for a client that wants to offer named buttons.
    gpayUrl: `tez://upi/pay?${query}`,
    phonePeUrl: `phonepe://pay?${query}`,
    paytmUrl: `paytmmp://pay?${query}`,
    payeeVpa,
    payeeName,
    amount,
    currency: env.upi.currency || 'INR',
    currencySymbol: booking.payment?.currencySymbol || '₹',
    reference,
    /**
     * What the customer has to do when they come back, spelled out so the app
     * does not have to carry its own copy of the rule.
     */
    requiresReference: true,
    referenceLabel: 'UPI transaction ID (UTR)',
    referenceHint: 'Usually a 12-digit number on your payment receipt.',
  };
}

/**
 * The payment sub-document for a brand-new booking.
 *
 * Always starts at Pending, whichever method was chosen. GPay is verified
 * through Razorpay after checkout, and cash stays Pending until confirmed.
 */
function initialPayment({ amount, currency, currencySymbol, method, bookingCode }) {
  const isOnline = method === PAYMENT_METHOD.GPAY;
  const gateway = isOnline ? onlineMode() : null;
  // Only a direct-UPI booking names a payee: a Razorpay checkout collects into
  // the merchant account, and writing a VPA on it would describe the wrong
  // destination on the customer's own receipt.
  const payee = gateway === 'upi' ? upiPayee() : null;

  return {
    amount,
    currency,
    currencySymbol,
    gateway,
    payeeVpa: payee?.vpa || null,
    payeeName: payee?.name || null,
    isTruePayment: false,
    verifiedBy: null,
    reference: String(bookingCode || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase() || null,
    transactionSubmittedAt: null,
    history: [
      {
        status: PAYMENT_STATUS.UNPAID,
        at: new Date(),
        byRole: 'customer',
        note:
          method === PAYMENT_METHOD.CASH
            ? 'Cash on pay - unpaid until marked Paid by the operator.'
            : gateway === 'upi'
              ? `Unpaid - awaiting online payment by UPI to ${payee?.vpa || 'the operator'}.`
              : 'Unpaid - awaiting online payment.',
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
      'Gateway payments are verified by the payment provider, not by a reference.',
      'PAYMENT_GATEWAY_VERIFICATION_REQUIRED'
    );
  }

  const reference = String(transactionId).trim().toUpperCase();

  /**
   * Checked here as well as in the validator because this is the only place
   * that knows the deployment's pattern, and because a mistyped UTR costs the
   * customer a rejection and a second trip through the payment screen.
   */
  if (!isValidUpiReference(reference)) {
    throw ApiError.badRequest(
      'That does not look like a transaction reference. Copy it exactly as it appears on your payment receipt.',
      'PAYMENT_REFERENCE_INVALID',
      { field: 'transactionId' }
    );
  }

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
            PAYMENT_STATUS.UNPAID,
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
        // An administrator checked the bank credit. That is a confirmation of
        // money received, so it carries the same weight as a gateway capture.
        'payment.isTruePayment': true,
        'payment.verifiedBy': 'admin',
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
        'payment.isTruePayment': false,
        'payment.verifiedBy': null,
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
        // Cash in hand is money received, confirmed by the person who took it.
        'payment.isTruePayment': true,
        'payment.verifiedBy': 'cash',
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

/** Customer cannot auto-mark Cash as Paid; payment status is controlled by Admin. */
async function confirmCashPaid({ booking }) {
  if (booking.paymentMethod !== PAYMENT_METHOD.CASH) {
    throw ApiError.badRequest(
      'This booking is not set to pay by cash on travel.',
      'PAYMENT_METHOD_NOT_CASH'
    );
  }
  throw ApiError.conflict(
    'Payment status is controlled by the operator. The operator will mark this payment as Paid once received.',
    'ADMIN_PAYMENT_CONTROL'
  );
}

/**
 * Admin-controlled payment status update: Paid or Unpaid.
 *
 * Once a booking is marked Paid, it cannot be reverted back to Unpaid.
 */
async function adminSetPaymentStatus({ booking, admin, status, note }) {
  if (status !== PAYMENT_STATUS.PAID && status !== PAYMENT_STATUS.UNPAID) {
    throw ApiError.badRequest(
      'Payment status can only be set to Paid or Unpaid.',
      'INVALID_PAYMENT_STATUS'
    );
  }

  if (booking.paymentStatus === PAYMENT_STATUS.PAID && status === PAYMENT_STATUS.UNPAID) {
    throw ApiError.conflict(
      'Once a payment is marked Paid, it cannot be changed back to Unpaid.',
      'PAYMENT_ALREADY_PAID'
    );
  }

  if (booking.paymentStatus === status) {
    return booking;
  }

  const now = new Date();
  const adminName = admin.name || admin.username || null;
  const isPaid = status === PAYMENT_STATUS.PAID;

  const updateFields = isPaid
    ? {
        paymentStatus: PAYMENT_STATUS.PAID,
        'payment.isTruePayment': true,
        'payment.verifiedBy': booking.paymentMethod === PAYMENT_METHOD.CASH ? 'cash' : 'admin',
        'payment.verifiedAt': now,
        'payment.verifiedByAdminId': admin._id,
        'payment.verifiedByAdminName': adminName,
        'payment.rejectionReason': null,
        ...(booking.paymentMethod === PAYMENT_METHOD.CASH ? { 'payment.collectedAt': now } : {}),
      }
    : {
        paymentStatus: PAYMENT_STATUS.UNPAID,
        'payment.isTruePayment': false,
        'payment.verifiedBy': null,
        'payment.verifiedAt': null,
        'payment.verifiedByAdminId': null,
        'payment.verifiedByAdminName': null,
      };

  const updated = await Booking.findOneAndUpdate(
    {
      _id: booking._id,
      ...(isPaid ? { paymentStatus: { $ne: PAYMENT_STATUS.PAID } } : { paymentStatus: { $ne: PAYMENT_STATUS.PAID } }),
    },
    {
      $set: updateFields,
      $push: {
        'payment.history': {
          status,
          at: now,
          byRole: 'admin',
          byId: admin._id.toString(),
          byName: adminName,
          note: note || (isPaid ? 'Marked Paid by admin.' : 'Marked Unpaid by admin.'),
        },
      },
    },
    { new: true }
  );

  if (!updated) {
    throw ApiError.conflict(
      'This payment was already marked Paid and cannot be modified.',
      'PAYMENT_ALREADY_PAID'
    );
  }

  logger.info(`Payment status for ${updated.bookingCode} set to ${status} by ${admin.username}`);
  return updated;
}

/**
 * The customer's own acknowledgements after a verified payment: the Completed
 * and Confirm Paid actions in the app.
 *
 * Gated on `isTruePayment` rather than on `paymentStatus`, because the whole
 * point of the pair of buttons is that they appear only once the money has
 * actually been confirmed. A customer who merely submitted a UTR sees nothing
 * here until an administrator - or the gateway - has confirmed it.
 *
 * Neither action changes the booking's status or its payment status. Closing a
 * booking is the operator's decision (see BOOKING_STATUS_TRANSITIONS), and a
 * payment already verified cannot become more verified. What these record is
 * the customer's half of the receipt, which is what makes a later dispute
 * resolvable: two timestamps from two parties rather than one from the office.
 */
async function acknowledge({ booking, customer, action }) {
  if (!booking.payment?.isTruePayment) {
    throw ApiError.conflict(
      'This payment has not been verified yet, so there is nothing to confirm. ' +
        'We will update the booking as soon as the payment is confirmed.',
      'PAYMENT_NOT_VERIFIED',
      { paymentStatus: booking.paymentStatus }
    );
  }

  const field =
    action === 'completed' ? 'payment.customerCompletedAt' : 'payment.customerConfirmedPaidAt';
  const now = new Date();

  const updated = await Booking.findOneAndUpdate(
    {
      _id: booking._id,
      customerId: customer._id,
      'payment.isTruePayment': true,
      // Idempotent: a second tap on an already-recorded acknowledgement is a
      // double tap, not an error, and is handled below rather than refused.
      [field]: null,
    },
    {
      $set: { [field]: now },
      $push: {
        'payment.history': {
          status: booking.paymentStatus,
          at: now,
          byRole: 'customer',
          byId: customer._id.toString(),
          byName: customer.fullName || null,
          note:
            action === 'completed'
              ? 'Customer marked the travel complete.'
              : 'Customer confirmed the payment.',
        },
      },
    },
    { new: true }
  );

  if (updated) {
    logger.info(`Booking ${updated.bookingCode}: customer acknowledged "${action}".`);
    return updated;
  }

  // Already recorded, or the booking moved on. Return the current document so
  // the app re-renders from the truth rather than showing an error for a tap
  // that had already been counted.
  const current = await Booking.findById(booking._id);
  if (current && current.customerId.toString() === customer._id.toString()) {
    return current;
  }

  throw ApiError.conflict(
    'This booking changed while it was being confirmed. Refresh and try again.',
    'PAYMENT_STATE_CHANGED'
  );
}

module.exports = {
  isGpayEnabled,
  isRazorpayEnabled,
  isDirectUpiEnabled,
  onlineMode,
  upiPayee,
  isValidUpiReference,
  acknowledge,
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
  adminSetPaymentStatus,
};
