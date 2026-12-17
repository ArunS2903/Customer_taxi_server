'use strict';

/**
 * Single source of truth for the enums that cross the API boundary.
 * The Flutter client mirrors these strings in core/constants/booking_status.dart;
 * changing a value here is a breaking API change.
 */

const BOOKING_STATUS = {
  PENDING: 'Pending',
  CONFIRMED: 'Confirmed',
  DRIVER_ASSIGNED: 'Driver Assigned',
  DRIVER_ARRIVED: 'Driver Arrived',
  IN_PROGRESS: 'In Progress',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
};

const BOOKING_STATUS_VALUES = Object.values(BOOKING_STATUS);

/** Statuses a customer is still allowed to cancel from. */
const CANCELLABLE_STATUSES = [
  BOOKING_STATUS.PENDING,
  BOOKING_STATUS.CONFIRMED,
  BOOKING_STATUS.DRIVER_ASSIGNED,
  BOOKING_STATUS.DRIVER_ARRIVED,
];

/** Statuses that count as "not finished yet" for the Active/Upcoming tabs. */
const ACTIVE_STATUSES = [
  BOOKING_STATUS.DRIVER_ASSIGNED,
  BOOKING_STATUS.DRIVER_ARRIVED,
  BOOKING_STATUS.IN_PROGRESS,
];

/** Statuses that remain under the Upcoming tab (including when driver is assigned). */
const UPCOMING_STATUSES = [
  BOOKING_STATUS.PENDING,
  BOOKING_STATUS.CONFIRMED,
  BOOKING_STATUS.DRIVER_ASSIGNED,
  BOOKING_STATUS.DRIVER_ARRIVED,
  BOOKING_STATUS.IN_PROGRESS,
];

const TERMINAL_STATUSES = [BOOKING_STATUS.COMPLETED, BOOKING_STATUS.CANCELLED];

/**
 * What a booking is for.
 *
 * `hire` is the current model: one specific vehicle, held for a date range and
 * priced from that vehicle's daily rate.
 *
 * `trip` is the original point-to-point taxi booking - a category, a route and
 * a per-kilometre fare. No new trip bookings are created, but years of them may
 * sit in the collection, and they still have to read and render correctly.
 * That is why `trip` is the schema default: a document written before this
 * field existed has no value for it, and Mongoose fills a missing path with the
 * default when it hydrates. A default of `hire` would silently relabel every
 * historical trip.
 */
const BOOKING_TYPE = {
  HIRE: 'hire',
  TRIP: 'trip',
};

const BOOKING_TYPE_VALUES = Object.values(BOOKING_TYPE);

/** Hire period limits, enforced by the validator and echoed in /public/app-config. */
const HIRE_LIMITS = {
  MIN_DAYS: 1,
  MAX_DAYS: 90,
  // How far ahead a hire may start. Stops a typo booking a car for 2047.
  MAX_ADVANCE_DAYS: 365,
  // A hire may start this many minutes in the past, to absorb clock skew and
  // the time between opening the form and submitting it.
  START_GRACE_MINUTES: 30,

  /**
   * Overshoot forgiven before a part-day is charged as a whole day.
   *
   * Without it, a period a millisecond over three days bills as four - which a
   * client computing "three days from now" produces routinely, since its two
   * ends are evaluated a few milliseconds apart. It also spares a customer who
   * hands the keys back slightly late a full extra day's charge.
   */
  DAY_ROUNDING_GRACE_MINUTES: 15,
};

/**
 * Whether a driver has been put on a booking yet.
 *
 * Derived, never stored. `Booking.driver` is the fact - a snapshot of the
 * person who was allocated - and these two strings are the way that fact is
 * phrased for a customer, who should not have to infer "no driver yet" from a
 * null. A stored copy would be a second place the same truth lived, and the two
 * would eventually disagree; see the `driverAllocationStatus` virtual on the
 * Booking model.
 */
const DRIVER_ALLOCATION_STATUS = {
  NOT_ALLOCATED: 'Not Allocated',
  ALLOCATED: 'Allocated',
};

const DRIVER_ALLOCATION_STATUS_VALUES = Object.values(DRIVER_ALLOCATION_STATUS);

const PAYMENT_METHOD = {
  CASH: 'Cash',
  GPAY: 'GPay',
  UPI: 'UPI',
  CARD: 'Card',
  WALLET: 'Wallet',
};

const PAYMENT_METHOD_VALUES = Object.values(PAYMENT_METHOD);

/**
 * The methods a customer may choose for a hire: pay now by GPay, or pay the
 * driver on arrival.
 *
 * The full list above stays longer than this one on purpose. UPI, Card and
 * Wallet are still valid values on historical bookings, so they must remain in
 * the schema enum - but they are not offered for a new hire, because nothing in
 * this system can take or verify them.
 */
const HIRE_PAYMENT_METHODS = [PAYMENT_METHOD.GPAY, PAYMENT_METHOD.CASH];

const PAYMENT_STATUS = {
  UNPAID: 'Unpaid',
  PENDING: 'Pending',
  /**
   * The customer says they have paid and has given a reference, but nobody has
   * checked it against the bank yet.
   *
   * Used for legacy direct-UPI claims, where there is no provider response the
   * backend can verify. New GPay payments use Razorpay and do not enter this
   * state.
   */
  AWAITING_VERIFICATION: 'Awaiting Verification',
  PAID: 'Paid',
  FAILED: 'Failed',
  REFUNDED: 'Refunded',
};

const PAYMENT_STATUS_VALUES = Object.values(PAYMENT_STATUS);

/** Statuses that mean money is still owed on the booking. */
const UNSETTLED_PAYMENT_STATUSES = [
  PAYMENT_STATUS.UNPAID,
  PAYMENT_STATUS.PENDING,
  PAYMENT_STATUS.AWAITING_VERIFICATION,
  PAYMENT_STATUS.FAILED,
];

const CUSTOMER_STATUS = {
  ACTIVE: 'active',
  SUSPENDED: 'suspended',
  DELETION_REQUESTED: 'deletion_requested',
};

const CUSTOMER_STATUS_VALUES = Object.values(CUSTOMER_STATUS);

const OTP_PURPOSE = {
  REGISTER: 'register',
  LOGIN: 'login',
  VERIFY_PHONE: 'verify_phone',
  VERIFY_EMAIL: 'verify_email',
  RESET_PASSWORD: 'reset_password',
};

const OTP_PURPOSE_VALUES = Object.values(OTP_PURPOSE);

const OTP_CHANNEL = { SMS: 'sms', EMAIL: 'email' };

const ADDRESS_LABEL = { HOME: 'Home', OFFICE: 'Office', OTHER: 'Other' };

const NOTIFICATION_TYPE = {
  ACCOUNT: 'account',
  BOOKING_CREATED: 'booking_created',
  BOOKING_STATUS: 'booking_status',
  DRIVER_ASSIGNED: 'driver_assigned',
  DRIVER_ARRIVED: 'driver_arrived',
  TRIP_COMPLETED: 'trip_completed',
  BOOKING_CANCELLED: 'booking_cancelled',
  PAYMENT: 'payment',
  PROMOTION: 'promotion',
};

const CANCELLATION_REASONS = [
  'Driver is taking too long',
  'Booked by mistake',
  'Found another ride',
  'Plans changed',
  'Wrong pickup location',
  'Driver asked to cancel',
  'Other',
];

/** Cancellation reasons that must never attract a fee, whoever is at fault. */
const NO_FEE_REASONS = ['Driver asked to cancel', 'Wrong pickup location'];

/**
 * Which booking statuses an admin may move a booking to from where it is now.
 *
 * Declared as data rather than as a chain of ifs in the controller, so the
 * whole policy is readable at once and the API can tell the panel what to offer
 * instead of the panel guessing and being refused.
 *
 * The driver steps are reachable but skippable: a hire handed over at the
 * counter goes Confirmed -> In Progress without anyone being dispatched.
 */
const BOOKING_STATUS_TRANSITIONS = {
  [BOOKING_STATUS.PENDING]: [
    BOOKING_STATUS.CONFIRMED,
    BOOKING_STATUS.CANCELLED,
  ],
  [BOOKING_STATUS.CONFIRMED]: [
    BOOKING_STATUS.DRIVER_ASSIGNED,
    BOOKING_STATUS.COMPLETED,
    BOOKING_STATUS.CANCELLED,
  ],
  [BOOKING_STATUS.DRIVER_ASSIGNED]: [
    BOOKING_STATUS.COMPLETED,
    BOOKING_STATUS.CANCELLED,
  ],
  [BOOKING_STATUS.DRIVER_ARRIVED]: [
    BOOKING_STATUS.COMPLETED,
    BOOKING_STATUS.CANCELLED,
  ],
  [BOOKING_STATUS.IN_PROGRESS]: [
    BOOKING_STATUS.COMPLETED,
    BOOKING_STATUS.CANCELLED,
  ],
  // Terminal: nothing follows a completed or cancelled booking.
  [BOOKING_STATUS.COMPLETED]: [],
  [BOOKING_STATUS.CANCELLED]: [],
};

module.exports = {
  BOOKING_STATUS,
  BOOKING_STATUS_VALUES,
  BOOKING_STATUS_TRANSITIONS,
  CANCELLABLE_STATUSES,
  ACTIVE_STATUSES,
  UPCOMING_STATUSES,
  TERMINAL_STATUSES,
  BOOKING_TYPE,
  BOOKING_TYPE_VALUES,
  HIRE_LIMITS,
  DRIVER_ALLOCATION_STATUS,
  DRIVER_ALLOCATION_STATUS_VALUES,
  PAYMENT_METHOD,
  PAYMENT_METHOD_VALUES,
  HIRE_PAYMENT_METHODS,
  PAYMENT_STATUS,
  PAYMENT_STATUS_VALUES,
  UNSETTLED_PAYMENT_STATUSES,
  CUSTOMER_STATUS,
  CUSTOMER_STATUS_VALUES,
  OTP_PURPOSE,
  OTP_PURPOSE_VALUES,
  OTP_CHANNEL,
  ADDRESS_LABEL,
  NOTIFICATION_TYPE,
  CANCELLATION_REASONS,
  NO_FEE_REASONS,
};
