'use strict';

const { z } = require('zod');
const {
  BOOKING_STATUS_VALUES,
  BOOKING_TYPE_VALUES,
  PAYMENT_METHOD_VALUES,
  PAYMENT_STATUS_VALUES,
} = require('../constants/domain');

/**
 * Admin booking and payment request schemas.
 *
 * Kept apart from validators/index.js, which holds the customer-facing shapes,
 * for the same reason validators/vehicle.js is: these belong to the admin
 * module and nothing here crosses the mobile app's API boundary.
 */

const objectId = z
  .string()
  .trim()
  .regex(/^[a-f\d]{24}$/i, 'Not a valid id.');

/** Coerces "" to undefined, so an untouched filter is absent. */
const blankToUndefined = (schema) =>
  z.preprocess((value) => (value === '' || value === null ? undefined : value), schema);

const optionalDate = blankToUndefined(
  z.coerce.date({ error: 'Not a valid date.' }).optional()
);

const listBookingsQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),

    bookingStatus: blankToUndefined(z.enum(BOOKING_STATUS_VALUES).optional()),
    paymentStatus: blankToUndefined(z.enum(PAYMENT_STATUS_VALUES).optional()),
    paymentMethod: blankToUndefined(z.enum(PAYMENT_METHOD_VALUES).optional()),
    bookingType: blankToUndefined(z.enum(BOOKING_TYPE_VALUES).optional()),

    vehicleId: blankToUndefined(objectId.optional()),
    customerId: blankToUndefined(objectId.optional()),

    /**
     * The payment queue: bookings where a customer has claimed to have paid and
     * nobody has checked yet. A filter of its own rather than
     * `paymentStatus=Awaiting Verification`, because it is the one view an admin
     * opens every day and a named flag is harder to get wrong than a string
     * containing a space.
     */
    awaitingVerification: z.preprocess(
      (value) => (value === undefined || value === '' ? undefined : value),
      z
        .enum(['true', 'false'])
        .optional()
        .transform((value) => (value === undefined ? undefined : value === 'true'))
    ),

    /**
     * Bookings with or without a driver on them.
     *
     * A named flag rather than leaving the panel to ask for
     * `bookingStatus=Driver Assigned`, because those are different questions: a
     * booking can be In Progress with a driver on it, and one can be Confirmed
     * with nobody allocated yet. "Who still needs a driver?" is the view an
     * operator opens, so it gets a filter of its own.
     */
    driverAllocated: z.preprocess(
      (value) => (value === undefined || value === '' ? undefined : value),
      z
        .enum(['true', 'false'])
        .optional()
        .transform((value) => (value === undefined ? undefined : value === 'true'))
    ),

    /** Bookings whose hire period overlaps this window. */
    from: optionalDate,
    to: optionalDate,

    search: z.string().trim().max(160).optional(),

    sortBy: z
      .enum(['createdAt', 'hire.startAt', 'estimatedFare', 'bookingStatus', 'paymentStatus'])
      .default('createdAt'),
    sortDir: z.enum(['asc', 'desc']).default('desc'),
  })
  .refine(
    (data) => !data.from || !data.to || data.to.getTime() >= data.from.getTime(),
    { message: 'The end of the range must not be before its start.', path: ['to'] }
  );

const bookingIdParamSchema = z.object({
  bookingId: objectId,
});

const updateStatusSchema = z.object({
  status: z.enum(BOOKING_STATUS_VALUES, {
    error: () => `Status must be one of: ${BOOKING_STATUS_VALUES.join(', ')}.`,
  }),
  // Written into the status history, so the trail explains itself later.
  note: z.string().trim().max(300).optional(),
});

/**
 * Verifying a payment takes no amount and no reference.
 *
 * Both already exist on the booking: the amount was fixed when it was created
 * and the reference was submitted by the customer. Accepting either here would
 * let the panel mark a different sum paid than the one that was owed.
 */
const verifyPaymentSchema = z.object({
  note: z.string().trim().max(300).optional(),
});

const rejectPaymentSchema = z.object({
  reason: z
    .string({ error: 'Say why the payment could not be verified.' })
    .trim()
    .min(3, 'Say why the payment could not be verified.')
    .max(300),
});

const collectCashSchema = z.object({
  note: z.string().trim().max(300).optional(),
});

const updatePaymentStatusSchema = z.object({
  status: z.enum(['Paid', 'Unpaid'], {
    error: () => 'Payment status must be Paid or Unpaid.',
  }),
  note: z.string().trim().max(300).optional(),
});

/**
 * Allocating a driver.
 *
 * Only the driver and a note. Everything else about the allocation - the
 * snapshot, the timestamp, the status move, who did it - is produced by the
 * server, for the same reason a client cannot propose a fare: the panel saying
 * who the driver is must not also get to say what the booking then claims
 * about them.
 */
const allocateDriverSchema = z.object({
  driverId: objectId,
  note: z.string().trim().max(300).optional(),
});

const releaseDriverSchema = z.object({
  reason: z.string().trim().max(300).optional(),
});

const listAdminNotificationsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  unreadOnly: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
  actionRequiredOnly: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
});

const notificationIdParamSchema = z.object({
  notificationId: objectId,
});

module.exports = {
  listBookingsQuerySchema,
  bookingIdParamSchema,
  updateStatusSchema,
  verifyPaymentSchema,
  rejectPaymentSchema,
  collectCashSchema,
  updatePaymentStatusSchema,
  allocateDriverSchema,
  releaseDriverSchema,
  listAdminNotificationsQuerySchema,
  notificationIdParamSchema,
};
