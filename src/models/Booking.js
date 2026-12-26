'use strict';

const mongoose = require('mongoose');
const { toPublicUrl, toPublicUrls } = require('../utils/media');
const {
  BOOKING_STATUS,
  BOOKING_STATUS_VALUES,
  BOOKING_TYPE,
  BOOKING_TYPE_VALUES,
  PAYMENT_METHOD_VALUES,
  PAYMENT_STATUS,
  PAYMENT_STATUS_VALUES,
  TERMINAL_STATUSES,
  DRIVER_ALLOCATION_STATUS,
} = require('../constants/domain');

const placeSchema = new mongoose.Schema(
  {
    address: { type: String, required: true, trim: true, maxlength: 500 },
    latitude: { type: Number, required: true, min: -90, max: 90 },
    longitude: { type: Number, required: true, min: -180, max: 180 },
    placeId: { type: String, trim: true },
  },
  { _id: false }
);

/**
 * The priced fare, itemised. Stored as computed by the server so the booking
 * can always explain its own number, even after the admin edits the price list.
 */
const fareBreakdownSchema = new mongoose.Schema(
  {
    currency: { type: String, default: 'INR' },
    currencySymbol: { type: String, default: '₹' },
    baseFare: { type: Number, default: 0 },
    baseDistanceKm: { type: Number, default: 0 },
    distanceFare: { type: Number, default: 0 },
    timeFare: { type: Number, default: 0 },
    platformFee: { type: Number, default: 0 },
    additionalCharges: {
      type: [
        new mongoose.Schema(
          {
            label: { type: String, required: true },
            amount: { type: Number, required: true },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    waitingCharge: { type: Number, default: 0 },
    nightSurcharge: { type: Number, default: 0 },
    surgeMultiplier: { type: Number, default: 1 },
    subtotal: { type: Number, default: 0 },
    minimumFareApplied: { type: Boolean, default: false },
    taxPercent: { type: Number, default: 0 },
    taxAmount: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
    // Which FareRule produced these numbers, for admin-side auditing.
    fareRuleId: { type: mongoose.Schema.Types.ObjectId, ref: 'FareRule' },
  },
  { _id: false }
);

const statusHistorySchema = new mongoose.Schema(
  {
    status: { type: String, enum: BOOKING_STATUS_VALUES, required: true },
    at: { type: Date, required: true, default: Date.now },
    // 'customer' | 'admin' | 'driver' | 'system'
    byRole: { type: String, default: 'system' },
    byId: { type: String, default: null },
    note: { type: String, trim: true, maxlength: 300 },
  },
  { _id: false }
);

/**
 * The driver allocated to this booking, snapshotted at allocation time.
 *
 * Written by the admin panel only - the customer app reads it to show "your
 * driver" and can never set it. A snapshot rather than a join for the same
 * reason the vehicle and the customer's contact details are copied onto a
 * booking: the roster changes, drivers leave, phone numbers are reissued, and a
 * booking from March must still say who took the car out and on what number the
 * customer was told to reach them. `driverId` keeps the live link for anyone who
 * wants the current roster entry.
 *
 * The presence of this sub-document *is* the driver-allocation status; see the
 * `driverAllocationStatus` virtual below.
 */
const driverSchema = new mongoose.Schema(
  {
    /** The Mongo `_id` of the roster entry in the Driver collection. */
    driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver', default: null },

    /**
     * The printable roster code, e.g. `DRV-0007`.
     *
     * Separate from `driverId` and worth both: an operator reads this one over
     * the phone and types it into the search box, which nobody does with a
     * 24-character hex id. See constants/driver.js.
     */
    driverCode: { type: String, trim: true, uppercase: true, default: null },

    name: { type: String, trim: true },
    phone: { type: String, trim: true },
    photoUrl: { type: String, trim: true },
    rating: { type: Number, min: 0, max: 5 },
    vehicleNumber: { type: String, trim: true },
    vehicleModel: { type: String, trim: true },
    assignedAt: { type: Date },

    /** Which admin allocated them, so "who put Rahul on this?" has an answer. */
    allocatedByAdminId: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    allocatedByAdminName: { type: String, trim: true, default: null },

    /** Free-text note the admin left with the allocation. */
    note: { type: String, trim: true, maxlength: 300, default: null },

    /**
     * Whether the customer was actually texted the driver's details, and where.
     *
     * Recorded on the booking rather than only on the notification row because
     * "did the customer get the driver's number?" is a question asked about the
     * booking, usually with the customer on the phone saying nobody called them.
     */
    smsTo: { type: String, trim: true, default: null },
    smsSentAt: { type: Date, default: null },
    smsError: { type: String, trim: true, maxlength: 300, default: null },

    /** Whether the allocated driver was emailed the trip details and directions. */
    emailTo: { type: String, trim: true, default: null },
    emailSentAt: { type: Date, default: null },
    emailError: { type: String, trim: true, maxlength: 300, default: null },
  },
  { _id: false }
);

/**
 * The vehicle as it was when it was hired.
 *
 * A snapshot, for the same reason the customer's name and phone are copied onto
 * the booking: the admin edits vehicles, re-prices them and eventually sells
 * them, and a booking from March must still say which car went out and at what
 * rate. `vehicleId` keeps the live link for anyone who wants the current
 * record; these fields are what the booking itself means.
 */
const vehicleSnapshotSchema = new mongoose.Schema(
  {
    name: { type: String, trim: true },
    brand: { type: String, trim: true },
    model: { type: String, trim: true },
    year: { type: Number },
    registrationNumber: { type: String, trim: true, uppercase: true },
    category: { type: String, trim: true },
    seatingCapacity: { type: Number },
    fuelType: { type: String, trim: true },
    transmission: { type: String, trim: true },

    /** The cover photo, kept as it was so a booking card never loses its image. */
    imageUrl: { type: String, trim: true, default: null },

    /**
     * Every photograph the vehicle had when it was booked, cover first.
     *
     * Snapshotted alongside `imageUrl` because the Booked Details screen shows
     * the car's whole gallery, and a customer looking at a past hire should see
     * the car they were shown - not whatever photographs the admin has since
     * replaced. The live set is still reachable through `vehicleId` for anyone
     * who wants today's pictures instead.
     */
    imageUrls: { type: [String], default: [] },
  },
  { _id: false }
);

/**
 * The hire itself: which days the car is out, and the arithmetic that turns
 * that into money.
 *
 * `dailyRate` and `securityDeposit` are copied from the vehicle at booking time
 * and never recomputed. Re-deriving the total from the vehicle's current rate
 * would quietly change the price of a booking the customer has already agreed
 * to, which is the one thing a stored total must never do.
 */
const hireSchema = new mongoose.Schema(
  {
    startAt: { type: Date, required: true },
    endAt: { type: Date, required: true },

    /**
     * Billable days, as charged. Derived from the period but stored, because
     * this is the multiplier the customer was shown; recomputing it later from
     * a changed rounding rule would not match the total next to it.
     */
    days: { type: Number, required: true, min: 1 },

    dailyRate: { type: Number, required: true, min: 0 },
    hireCharge: { type: Number, required: true, min: 0 },
    // Refundable, and separate from hireCharge so the UI can say so.
    securityDeposit: { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

/**
 * One state change in a payment's life, so "why does this say Paid?" always has
 * an answer naming who decided that and when.
 */
const paymentEventSchema = new mongoose.Schema(
  {
    status: { type: String, enum: PAYMENT_STATUS_VALUES, required: true },
    at: { type: Date, required: true, default: Date.now },
    // 'customer' | 'admin' | 'system'
    byRole: { type: String, default: 'system' },
    byId: { type: String, default: null },
    byName: { type: String, trim: true, default: null },
    note: { type: String, trim: true, maxlength: 300, default: null },
  },
  { _id: false }
);

/**
 * The payment record.
 *
 * The top-level `paymentMethod` and `paymentStatus` fields stay as they were -
 * every existing consumer reads them, and they remain the two scalars anyone
 * filtering or displaying a booking needs. This sub-document is the detail
 * behind them: the amount, the payment-provider identifiers, and who verified
 * it.
 *
 * `Paid` is written only after server-side gateway verification, customer cash
 * confirmation on a completed booking, or an admin's manual verification.
 */
const paymentSchema = new mongoose.Schema(
  {
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, default: 'INR', uppercase: true, maxlength: 3 },
    currencySymbol: { type: String, default: '₹', maxlength: 4 },

    /**
     * How this payment is being collected.
     *
     * `razorpay` is a gateway checkout the provider can confirm for us. `upi`
     * is a direct intent into the operator's own UPI ID - the money arrives
     * just the same, but nothing can query its status, so it is settled by an
     * administrator checking the bank credit. `null` is cash.
     */
    gateway: { type: String, enum: ['razorpay', 'upi'], default: null },

    /** The UPI ID the customer paid into, and the name their app displayed. */
    payeeVpa: { type: String, trim: true, default: null },
    payeeName: { type: String, trim: true, default: null },

    /**
     * Whether real money has been confirmed as received for this booking.
     *
     * The spec calls this `IsTruePayment`, and the distinction it draws is
     * worth keeping sharp: `paymentStatus === 'Paid'` is a *state*, which the
     * operator can also reach by taking cash; this flag is a *proof*, and only
     * two things may set it.
     *
     *   1. The payment provider confirmed a captured payment for this exact
     *      booking and amount (services/payment.service.js, verifyRazorpayPayment).
     *   2. An administrator checked the bank credit against the customer's UTR
     *      and confirmed it (payment.service.js, verify) - or took the cash.
     *
     * A customer saying they have paid never sets it. That is the whole point:
     * the app only shows the Completed / Confirm Paid actions once this is
     * true, so an unverified claim cannot unlock them.
     */
    isTruePayment: { type: Boolean, default: false },

    /** How the payment was proved: who or what confirmed the money arrived. */
    verifiedBy: {
      type: String,
      enum: ['gateway', 'admin', 'cash', null],
      default: null,
    },

    /**
     * Our own reference, put in the UPI `tr` field so a bank statement line can
     * be traced back to a booking. Unique per booking, not per attempt: a
     * customer who abandons GPay and retries is paying for the same booking.
     */
    reference: { type: String, trim: true, default: null },

    /** Razorpay order created for this booking. */
    razorpayOrderId: { type: String, trim: true, default: null },
    razorpayPaymentId: { type: String, trim: true, default: null },

    /**
     * The UTR or provider transaction ID associated with this booking.
     *
     * Unique across bookings (sparse, below): one transaction settles one
     * booking, so the same reference cannot pay for two hires.
     */
    transactionId: { type: String, trim: true, uppercase: true, default: undefined },
    transactionSubmittedAt: { type: Date, default: null },

    verifiedAt: { type: Date, default: null },
    verifiedByAdminId: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    verifiedByAdminName: { type: String, trim: true, default: null },

    rejectedAt: { type: Date, default: null },
    rejectionReason: { type: String, trim: true, maxlength: 300, default: null },

    /** How many times a reference has been offered and turned down. */
    rejectionCount: { type: Number, default: 0, min: 0 },

    // Set when cash is taken on arrival, so a cash booking has a time too.
    collectedAt: { type: Date, default: null },

    /**
     * The customer's own acknowledgements, shown as the Completed and Confirm
     * Paid actions once the payment is verified.
     *
     * Recorded rather than acted on: neither closes a booking or moves money,
     * because both of those are the operator's to decide. They are the
     * customer's side of the receipt, and the admin booking page shows them so
     * a dispute has two timestamps in it rather than one.
     */
    customerConfirmedPaidAt: { type: Date, default: null },
    customerCompletedAt: { type: Date, default: null },

    history: { type: [paymentEventSchema], default: [] },
  },
  { _id: false }
);

const businessContactSnapshotSchema = new mongoose.Schema(
  {
    businessName: { type: String, trim: true },
    adminContactName: { type: String, trim: true },
    adminPhone: { type: String, trim: true },
    adminEmail: { type: String, trim: true },
    supportPhone: { type: String, trim: true },
    supportEmail: { type: String, trim: true },
    capturedAt: { type: Date },
  },
  { _id: false }
);

const cancellationSchema = new mongoose.Schema(
  {
    reason: { type: String, trim: true, maxlength: 200 },
    remarks: { type: String, trim: true, maxlength: 500 },
    // 'customer' | 'admin' | 'driver' | 'system'
    cancelledByRole: { type: String, trim: true },
    cancelledById: { type: String, trim: true },
    cancelledAt: { type: Date },
    fee: { type: Number, default: 0, min: 0 },
    feeWaived: { type: Boolean, default: false },
  },
  { _id: false }
);

const bookingSchema = new mongoose.Schema(
  {
    // Human-readable reference shown to the customer, e.g. TX-000001.
    bookingCode: { type: String, required: true, unique: true, trim: true },

    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Customer',
      required: true,
      index: true,
    },

    // Denormalised contact details, captured at booking time. The admin app
    // reads these to reach the customer without a second lookup, and they stay
    // correct even if the customer later edits their profile.
    customerName: { type: String, required: true, trim: true },
    customerPhone: { type: String, trim: true },
    customerEmail: { type: String, trim: true, lowercase: true },

    /** `hire` for everything booked now; `trip` for the historical ones. */
    bookingType: {
      type: String,
      enum: BOOKING_TYPE_VALUES,
      default: BOOKING_TYPE.TRIP,
      required: true,
      index: true,
    },

    /**
     * The specific vehicle hired. Null on a legacy trip booking, which only
     * ever recorded a category.
     */
    vehicleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Vehicle',
      default: null,
      index: true,
    },
    vehicle: { type: vehicleSnapshotSchema, default: null },

    hire: { type: hireSchema, default: null },

    /**
     * The bookable category.
     *
     * No longer required: it was mandatory when a booking *was* a category, but
     * a hired vehicle need not be assigned to one. It is still filled in
     * whenever it can be - the admin dashboard and the mobile app both display
     * `vehicleTypeName` - which is why `vehicleTypeName` stayed required and is
     * populated from the vehicle's own category when no VehicleType exists.
     */
    vehicleTypeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'VehicleType',
      default: null,
      index: true,
    },
    vehicleTypeName: { type: String, required: true, trim: true },
    vehicleTypeCode: { type: String, trim: true, uppercase: true },

    /**
     * Where the customer is going. On a hire these are travel details rather
     * than a priced route - the fare comes from days, not distance - but they
     * are still required, because "where is my car going" is operationally the
     * first thing anyone asks.
     */
    pickup: { type: placeSchema, required: true },
    destination: { type: placeSchema, required: true },

    /**
     * Zero on a hire when the route could not be measured. Kept required so
     * every booking has a number here rather than a null the clients would each
     * have to defend against; `distanceSource` says where it came from.
     */
    distanceKm: { type: Number, required: true, min: 0, default: 0 },
    durationMinutes: { type: Number, required: true, min: 0, default: 0 },
    // Encoded Google polyline for redrawing the route on the details screen.
    routePolyline: { type: String, default: null },
    // 'google' when priced off Distance Matrix, 'haversine' for the dev fallback.
    distanceSource: { type: String, default: 'haversine' },

    estimatedFare: { type: Number, required: true, min: 0 },
    finalFare: { type: Number, default: null, min: 0 },
    fareBreakdown: { type: fareBreakdownSchema, default: () => ({}) },

    bookingStatus: {
      type: String,
      enum: BOOKING_STATUS_VALUES,
      default: BOOKING_STATUS.PENDING,
      required: true,
      index: true,
    },
    statusHistory: { type: [statusHistorySchema], default: [] },

    paymentMethod: { type: String, enum: PAYMENT_METHOD_VALUES, required: true },
    paymentStatus: {
      type: String,
      enum: PAYMENT_STATUS_VALUES,
      default: PAYMENT_STATUS.UNPAID,
      index: true,
    },

    /**
     * Detail behind the two scalars above. Null on a legacy trip booking, which
     * recorded a method and a status and nothing else.
     */
    payment: { type: paymentSchema, default: null },

    // Null for "ride now"; a future timestamp for a scheduled pickup.
    scheduledAt: { type: Date, default: null },
    // Stored verbatim for call-order bookings (e.g. "09:30") so the exact
    // pickup time entered by the operator is preserved across timezones.
    pickupTime: { type: String, trim: true, maxlength: 20, default: null },
    specialInstructions: { type: String, trim: true, maxlength: 500 },

    driver: { type: driverSchema, default: null },
    businessContactSnapshot: { type: businessContactSnapshotSchema, default: null },
    cancellation: { type: cancellationSchema, default: null },

    /**
     * Client-supplied key that makes POST /bookings idempotent. A repeated tap
     * or a Dio retry re-sends the same key and gets the original booking back
     * instead of creating a second one. Unique + sparse so bookings written by
     * other systems (admin, phone orders) need not carry one.
     */
    idempotencyKey: { type: String, default: undefined, trim: true },

    completedAt: { type: Date, default: null },
    source: { type: String, default: 'customer_app' },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

bookingSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });
/**
 * One bank transaction settles one booking. Sparse, so the bookings that have
 * no reference yet - every cash hire, and every GPay hire before the customer
 * submits one - do not all collide on a missing value.
 */
bookingSchema.index({ 'payment.transactionId': 1 }, { unique: true, sparse: true });
// Drives the admin payment queue: what is waiting to be verified, oldest first.
bookingSchema.index({ paymentStatus: 1, createdAt: -1 });
// Drives "which bookings does this car have", and the overlap report.
bookingSchema.index({ vehicleId: 1, bookingStatus: 1, 'hire.startAt': 1 });
// Drives My Bookings: newest first, filtered by customer and status.
bookingSchema.index({ customerId: 1, createdAt: -1 });
bookingSchema.index({ customerId: 1, bookingStatus: 1, createdAt: -1 });
// Drives the admin queue.
bookingSchema.index({ bookingStatus: 1, createdAt: -1 });
/**
 * Drives "what else is this driver on", which is what the allocation check
 * reads to stop one driver being put on two overlapping hires.
 */
bookingSchema.index({ 'driver.driverId': 1, bookingStatus: 1, 'hire.startAt': 1 });

bookingSchema.virtual('isTerminal').get(function isTerminal() {
  return TERMINAL_STATUSES.includes(this.bookingStatus);
});

/** The number to display: the final fare once known, otherwise the estimate. */
bookingSchema.virtual('displayFare').get(function displayFare() {
  return this.finalFare == null ? this.estimatedFare : this.finalFare;
});

bookingSchema.virtual('isHire').get(function isHire() {
  return (this.bookingType || BOOKING_TYPE.TRIP) === BOOKING_TYPE.HIRE;
});

/**
 * Whether a driver has been put on this booking.
 *
 * Derived from the snapshot rather than kept as its own flag, so there is no
 * second copy of the truth to drift: a booking with `driver.name` filled in and
 * a flag saying otherwise would show "no driver yet" next to the driver's phone
 * number. A name is the test rather than the sub-document's existence, because
 * an empty sub-document is still an object.
 */
bookingSchema.virtual('isDriverAllocated').get(function isDriverAllocated() {
  return Boolean(this.driver && (this.driver.name || this.driver.driverId));
});

/** The same fact as a string the app and the panel can show as-is. */
bookingSchema.virtual('driverAllocationStatus').get(function driverAllocationStatus() {
  return this.isDriverAllocated
    ? DRIVER_ALLOCATION_STATUS.ALLOCATED
    : DRIVER_ALLOCATION_STATUS.NOT_ALLOCATED;
});

/** True once the money is in: the only status that means settled. */
bookingSchema.virtual('isPaid').get(function isPaid() {
  return this.paymentStatus === PAYMENT_STATUS.PAID;
});

/**
 * Appends a payment event and moves both the sub-document and the top-level
 * `paymentStatus` together.
 *
 * The two are kept in step here rather than at each call site, because a
 * booking whose `payment.history` says verified while `paymentStatus` still
 * says Pending would show as unpaid in every list in the system.
 */
bookingSchema.methods.applyPaymentStatus = function applyPaymentStatus(
  status,
  { byRole = 'system', byId = null, byName = null, note = null } = {}
) {
  this.paymentStatus = status;

  if (!this.payment) {
    // A legacy booking with no payment sub-document still gets a trail.
    this.payment = {
      amount: this.displayFare || 0,
      currency: this.fareBreakdown?.currency || 'INR',
      currencySymbol: this.fareBreakdown?.currencySymbol || '₹',
      history: [],
    };
  }

  this.payment.history.push({ status, at: new Date(), byRole, byId, byName, note });
  return this;
};

/** Appends to statusHistory and moves bookingStatus in one place. */
bookingSchema.methods.applyStatus = function applyStatus(status, { byRole = 'system', byId = null, note } = {}) {
  this.bookingStatus = status;
  this.statusHistory.push({ status, at: new Date(), byRole, byId, note });
  if (status === BOOKING_STATUS.COMPLETED) {
    this.completedAt = new Date();
  }
  return this;
};

/**
 * The hire block for a response, or null on a legacy trip booking.
 *
 * `amountDue` is the one number a customer is asked to pay: the hire charge
 * plus the refundable deposit. It is computed rather than stored so it can
 * never disagree with the parts it is made of.
 */
bookingSchema.methods.hireJSON = function hireJSON() {
  if (!this.hire) return null;

  const symbol = this.fareBreakdown?.currencySymbol || '₹';

  return {
    startAt: this.hire.startAt,
    endAt: this.hire.endAt,
    days: this.hire.days,
    dailyRate: this.hire.dailyRate,
    hireCharge: this.hire.hireCharge,
    securityDeposit: this.hire.securityDeposit || 0,
    amountDue: (this.hire.hireCharge || 0) + (this.hire.securityDeposit || 0),
    currencySymbol: symbol,
    currency: this.fareBreakdown?.currency || 'INR',
  };
};

/**
 * The payment block for a response.
 *
 * Deliberately does not expose `payeeVpa` to the customer shape - the app gets
 * that from the payment-intent endpoint when it needs it, and a stored booking
 * does not need to carry a collection account around in every list response.
 */
bookingSchema.methods.paymentJSON = function paymentJSON({ includePayee = false } = {}) {
  const payment = this.payment;

  // A legacy booking has the two scalars and nothing else; report those rather
  // than null, so a client has one shape to read.
  if (!payment) {
    return {
      method: this.paymentMethod,
      status: this.paymentStatus,
      amount: this.displayFare,
      currencySymbol: this.fareBreakdown?.currencySymbol || '₹',
      transactionId: null,
      isPaid: this.isPaid,
      // A booking written before the flag existed was never gateway-verified,
      // so reporting false is the honest answer rather than a missing field.
      isTruePayment: false,
      verifiedBy: null,
      verifiedAt: null,
      collectedAt: null,
      awaitingVerification: false,
      rejectionReason: null,
      canConfirmCompletion: false,
      customerConfirmedPaidAt: null,
      customerCompletedAt: null,
      history: [],
    };
  }

  return {
    method: this.paymentMethod,
    status: this.paymentStatus,
    amount: payment.amount,
    currency: payment.currency || 'INR',
    currencySymbol: payment.currencySymbol || '₹',

    reference: payment.reference || null,
    transactionId: payment.transactionId || null,
    transactionSubmittedAt: payment.transactionSubmittedAt || null,

    isPaid: this.isPaid,
    awaitingVerification: this.paymentStatus === PAYMENT_STATUS.AWAITING_VERIFICATION,

    /**
     * Proof, as opposed to state - see the field's note on the schema. The app
     * gates the Completed and Confirm Paid actions on this, which is why it is
     * reported separately from `isPaid`.
     */
    isTruePayment: Boolean(payment.isTruePayment),
    verifiedBy: payment.verifiedBy || null,
    verifiedByName: payment.verifiedByAdminName || null,
    canConfirmCompletion: Boolean(payment.isTruePayment),
    customerConfirmedPaidAt: payment.customerConfirmedPaidAt || null,
    customerCompletedAt: payment.customerCompletedAt || null,

    verifiedAt: payment.verifiedAt || null,
    collectedAt: payment.collectedAt || null,

    rejectionReason: payment.rejectionReason || null,
    rejectionCount: payment.rejectionCount || 0,

    ...(includePayee
      ? { payeeVpa: payment.payeeVpa || null, payeeName: payment.payeeName || null }
      : {}),

    history: (payment.history || []).map((event) => ({
      status: event.status,
      at: event.at,
      byRole: event.byRole || 'system',
      byName: event.byName || null,
      note: event.note || null,
    })),
  };
};

/**
 * The driver block for a response, or null when nobody is allocated yet.
 *
 * Deliberately narrower than the stored sub-document: the customer gets the
 * name, the number to call and when it happened, and not which admin made the
 * decision or whether the text message bounced. Those are operational facts the
 * panel needs and the customer has no use for.
 */
bookingSchema.methods.driverJSON = function driverJSON({ forAdmin = false } = {}) {
  if (!this.isDriverAllocated) return null;

  const driver = this.driver;

  return {
    driverId: driver.driverId ? driver.driverId.toString() : null,
    driverCode: driver.driverCode || null,
    name: driver.name || null,
    phone: driver.phone || null,
    photoUrl: driver.photoUrl || null,
    rating: driver.rating ?? null,
    vehicleNumber: driver.vehicleNumber || null,
    vehicleModel: driver.vehicleModel || null,
    assignedAt: driver.assignedAt || null,

    ...(forAdmin
      ? {
          allocatedBy: driver.allocatedByAdminName || null,
          note: driver.note || null,
          smsTo: driver.smsTo || null,
          smsSentAt: driver.smsSentAt || null,
          smsError: driver.smsError || null,
          emailTo: driver.emailTo || null,
          emailSentAt: driver.emailSentAt || null,
          emailError: driver.emailError || null,
        }
      : {}),
  };
};

/**
 * The allocation status as its own block.
 *
 * Alongside `driver` rather than inside it, because the whole point is that it
 * reads correctly *before* there is a driver - a client should be able to show
 * "Driver not allocated yet" without first testing a null.
 */
bookingSchema.methods.driverAllocationJSON = function driverAllocationJSON() {
  return {
    status: this.driverAllocationStatus,
    isAllocated: this.isDriverAllocated,
    allocatedAt: this.isDriverAllocated ? this.driver.assignedAt || null : null,
    driverName: this.isDriverAllocated ? this.driver.name || null : null,
    driverPhone: this.isDriverAllocated ? this.driver.phone || null : null,
  };
};

bookingSchema.methods.toPublicJSON = function toPublicJSON() {
  const breakdown = this.fareBreakdown || {};
  return {
    id: this._id.toString(),
    bookingCode: this.bookingCode,
    bookingType: this.bookingType || BOOKING_TYPE.TRIP,

    customer: {
      id: this.customerId?.toString?.() ?? String(this.customerId),
      name: this.customerName,
      phone: this.customerPhone || null,
      email: this.customerEmail || null,
    },

    vehicleType: {
      id: this.vehicleTypeId ? this.vehicleTypeId.toString() : null,
      name: this.vehicleTypeName,
      code: this.vehicleTypeCode || null,
    },

    /** The actual car. Null on a legacy trip booking. */
    vehicle: this.vehicle
      ? {
          id: this.vehicleId ? this.vehicleId.toString() : null,
          name: this.vehicle.name || null,
          brand: this.vehicle.brand || null,
          model: this.vehicle.model || null,
          year: this.vehicle.year || null,
          registrationNumber: this.vehicle.registrationNumber || null,
          category: this.vehicle.category || null,
          seatingCapacity: this.vehicle.seatingCapacity || null,
          fuelType: this.vehicle.fuelType || null,
          transmission: this.vehicle.transmission || null,
          // Resolved on read, not as stored: a booking from before the media
          // paths were made relative still carries an unreachable host.
          imageUrl: toPublicUrl(this.vehicle.imageUrl),
          /**
           * Every photo, cover first. `imageUrl` is kept beside it rather than
           * being derived from the first entry, because a booking written
           * before the gallery was snapshotted has one and not the other.
           */
          imageUrls: toPublicUrls(this.vehicle.imageUrls),
        }
      : null,

    hire: this.hireJSON(),
    payment: this.paymentJSON(),

    pickup: {
      address: this.pickup.address,
      latitude: this.pickup.latitude,
      longitude: this.pickup.longitude,
      placeId: this.pickup.placeId || null,
    },
    destination: {
      address: this.destination.address,
      latitude: this.destination.latitude,
      longitude: this.destination.longitude,
      placeId: this.destination.placeId || null,
    },

    distanceKm: this.distanceKm,
    durationMinutes: this.durationMinutes,
    routePolyline: this.routePolyline || null,

    estimatedFare: this.estimatedFare,
    finalFare: this.finalFare,
    displayFare: this.displayFare,
    fareBreakdown: {
      currency: breakdown.currency || 'INR',
      currencySymbol: breakdown.currencySymbol || '₹',
      baseFare: breakdown.baseFare || 0,
      distanceFare: breakdown.distanceFare || 0,
      timeFare: breakdown.timeFare || 0,
      waitingCharge: breakdown.waitingCharge || 0,
      nightSurcharge: breakdown.nightSurcharge || 0,
      platformFee: breakdown.platformFee || 0,
      additionalCharges: (breakdown.additionalCharges || []).map((c) => ({
        label: c.label,
        amount: c.amount,
      })),
      surgeMultiplier: breakdown.surgeMultiplier || 1,
      subtotal: breakdown.subtotal || 0,
      minimumFareApplied: Boolean(breakdown.minimumFareApplied),
      taxPercent: breakdown.taxPercent || 0,
      taxAmount: breakdown.taxAmount || 0,
      total: breakdown.total || 0,
    },

    bookingStatus: this.bookingStatus,
    paymentMethod: this.paymentMethod,
    paymentStatus: this.paymentStatus,

    scheduledAt: this.scheduledAt,
    pickupTime: this.pickupTime || null,
    specialInstructions: this.specialInstructions || null,

    driver: this.driverJSON(),
    /** Readable whether or not a driver exists yet; see driverAllocationJSON. */
    driverAllocation: this.driverAllocationJSON(),
    driverAllocationStatus: this.driverAllocationStatus,

    businessContact: this.businessContactSnapshot
      ? {
          businessName: this.businessContactSnapshot.businessName || null,
          adminContactName: this.businessContactSnapshot.adminContactName || null,
          adminPhone: this.businessContactSnapshot.adminPhone || null,
          adminEmail: this.businessContactSnapshot.adminEmail || null,
          supportPhone: this.businessContactSnapshot.supportPhone || null,
          supportEmail: this.businessContactSnapshot.supportEmail || null,
        }
      : null,

    cancellation: this.cancellation
      ? {
          reason: this.cancellation.reason || null,
          remarks: this.cancellation.remarks || null,
          cancelledByRole: this.cancellation.cancelledByRole || null,
          cancelledAt: this.cancellation.cancelledAt || null,
          fee: this.cancellation.fee || 0,
          feeWaived: Boolean(this.cancellation.feeWaived),
        }
      : null,

    statusHistory: (this.statusHistory || []).map((h) => ({
      status: h.status,
      at: h.at,
      note: h.note || null,
    })),

    isTerminal: this.isTerminal,
    completedAt: this.completedAt,
    createdAt: this.createdAt,
    updatedAt: this.updatedAt,
  };
};

/** Compact shape for the My Bookings list; avoids shipping history and breakdown. */
bookingSchema.methods.toListJSON = function toListJSON() {
  return {
    id: this._id.toString(),
    bookingCode: this.bookingCode,
    bookingType: this.bookingType || BOOKING_TYPE.TRIP,
    pickupAddress: this.pickup.address,
    destinationAddress: this.destination.address,
    vehicleTypeName: this.vehicleTypeName,
    vehicleTypeCode: this.vehicleTypeCode || null,

    // Enough of the car to render a row without fetching the booking.
    vehicleName: this.vehicle?.name || null,
    registrationNumber: this.vehicle?.registrationNumber || null,
    vehicleImageUrl: toPublicUrl(this.vehicle?.imageUrl),

    hireStartAt: this.hire?.startAt || null,
    hireEndAt: this.hire?.endAt || null,
    hireDays: this.hire?.days || null,

    /**
     * Enough of the allocation to badge a row in My Bookings without opening
     * the booking, which is the whole reason the status is a string.
     */
    driverAllocationStatus: this.driverAllocationStatus,
    isDriverAllocated: this.isDriverAllocated,
    driverName: this.isDriverAllocated ? this.driver.name || null : null,
    driverPhone: this.isDriverAllocated ? this.driver.phone || null : null,

    distanceKm: this.distanceKm,
    estimatedFare: this.estimatedFare,
    finalFare: this.finalFare,
    displayFare: this.displayFare,
    currencySymbol: this.fareBreakdown?.currencySymbol || '₹',
    bookingStatus: this.bookingStatus,
    paymentStatus: this.paymentStatus,
    paymentMethod: this.paymentMethod,
    scheduledAt: this.scheduledAt,
    pickupTime: this.pickupTime || null,
    source: this.source || null,
    createdAt: this.createdAt,
  };
};

/**
 * Admin shape.
 *
 * Wider than the customer's: it carries the customer's contact details, the
 * collection account, the whole payment trail and the live vehicle id, all of
 * which the panel needs to act on a booking and none of which belongs in a
 * customer response.
 */
bookingSchema.methods.toAdminJSON = function toAdminJSON() {
  return {
    ...this.toPublicJSON(),

    customer: {
      id: this.customerId?.toString?.() ?? String(this.customerId),
      name: this.customerName,
      phone: this.customerPhone || null,
      email: this.customerEmail || null,
    },

    payment: this.paymentJSON({ includePayee: true }),

    // Carries who allocated the driver and whether the SMS actually landed.
    driver: this.driverJSON({ forAdmin: true }),

    vehicleId: this.vehicleId ? this.vehicleId.toString() : null,
    source: this.source || null,
    distanceSource: this.distanceSource || null,

    statusHistory: (this.statusHistory || []).map((event) => ({
      status: event.status,
      at: event.at,
      byRole: event.byRole || 'system',
      byId: event.byId || null,
      note: event.note || null,
    })),
  };
};

/** Compact admin row for the bookings table. */
bookingSchema.methods.toAdminListJSON = function toAdminListJSON() {
  return {
    ...this.toListJSON(),
    customerName: this.customerName,
    customerPhone: this.customerPhone || null,
    amountDue: this.payment?.amount ?? this.displayFare,
    awaitingVerification: this.paymentStatus === PAYMENT_STATUS.AWAITING_VERIFICATION,
    transactionId: this.payment?.transactionId || null,
    vehicleId: this.vehicleId ? this.vehicleId.toString() : null,
    driverCode: this.isDriverAllocated ? this.driver.driverCode || null : null,
  };
};

module.exports = mongoose.model('Booking', bookingSchema);
