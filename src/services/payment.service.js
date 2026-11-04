'use strict';

const Booking = require('../models/Booking');
const ApiError = require('../utils/ApiError');
const logger = require('../config/logger');
const { env } = require('../config/env');
const { PAYMENT_METHOD, PAYMENT_STATUS } = require('../constants/domain');

/**
 * Payment for a hire: a UPI deep link, a reference the customer copies back,
 * and an admin who confirms the money arrived.
 *
 * Why there is a human in the loop
 * --------------------------------
 * A `upi://pay` link hands the payment to the customer's own GPay app. Nothing
 * comes back: Android returns a result the payer's device composes, which
 * reports success whether or not money moved, and on iOS there is no result at
 * all. Treating that as proof of payment would mean any customer could mark
 * their own booking Paid by tapping back out of GPay.
 *
 * So the flow records a *claim* - "I paid, here is the UTR" - and parks it at
 * `Awaiting Verification`. An admin matches the UTR against the bank credit and
 * confirms. That is the only path to `Paid`, along with cash being collected,
 * and both are admin-only.
 *
 * The seam for a real gateway is the `verify` function below: a webhook that
 * has checked a provider signature would call it with `byRole: 'system'`, and
 * nothing else in the system would need to change.
 */

/** Whether this deployment can offer GPay at all. */
function isGpayEnabled() {
  return Boolean(env.upi.payeeVpa);
}

/** The payment methods a customer may actually choose right now. */
function offeredMethods() {
  return isGpayEnabled()
    ? [PAYMENT_METHOD.GPAY, PAYMENT_METHOD.CASH]
    : [PAYMENT_METHOD.CASH];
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
  if (!isGpayEnabled()) {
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
 * Always starts at Pending, whichever method was chosen. A GPay booking is not
 * "awaiting verification" until the customer actually claims to have paid, and
 * a cash booking stays Pending until the driver collects.
 */
function initialPayment({ amount, currency, currencySymbol, method, bookingCode }) {
  const payeeKnown = method === PAYMENT_METHOD.GPAY && isGpayEnabled();

  return {
    amount,
    currency,
    currencySymbol,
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
 * Confirms the money arrived. The only route to `Paid` for an online payment.
 *
 * `admin` is required for the audit trail: a Paid booking must always be able
 * to say who decided that. A gateway webhook integrated later would pass a
 * system actor here instead, which is the one place that would need to change.
 */
async function verify({ booking, admin, note }) {
  if (booking.paymentStatus === PAYMENT_STATUS.PAID) {
    throw ApiError.conflict('This payment is already verified.', 'PAYMENT_ALREADY_PAID');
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

/** Records cash taken on arrival. The other route to `Paid`, also admin-only. */
async function markCashCollected({ booking, admin, note }) {
  if (booking.paymentStatus === PAYMENT_STATUS.PAID) {
    throw ApiError.conflict('This booking is already paid.', 'PAYMENT_ALREADY_PAID');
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

module.exports = {
  isGpayEnabled,
  offeredMethods,
  referenceFor,
  buildIntent,
  initialPayment,
  submitReference,
  verify,
  reject,
  markCashCollected,
};
