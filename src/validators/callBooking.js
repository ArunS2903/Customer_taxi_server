'use strict';

const { z } = require('zod');
const { BOOKING_STATUS, BOOKING_STATUS_VALUES, PAYMENT_METHOD_VALUES } = require('../constants/domain');

const objectId = z
  .string()
  .trim()
  .regex(/^[a-f\d]{24}$/i, 'Not a valid id.');

const blankToUndefined = (schema) =>
  z.preprocess((value) => (value === '' || value === null ? undefined : value), schema);

const dateStringSchema = z
  .string({ error: 'Date is required.' })
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format.')
  .refine((value) => {
    const [y, m, d] = value.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
  }, 'Enter a valid calendar date.');

const timeStringSchema = z
  .string({ error: 'Pickup time is required.' })
  .trim()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Pickup time must be in HH:MM (24-hour) format.');

const createCallBookingSchema = z
  .object({
    customerId: blankToUndefined(objectId.optional()),
    customerName: z
      .string({ error: 'Customer name is required.' })
      .trim()
      .min(2, 'Customer name must be at least 2 characters.')
      .max(80, 'Customer name must be 80 characters or fewer.'),
    customerPhone: z
      .string({ error: 'Customer contact number is required.' })
      .trim()
      .min(7, 'Enter a valid customer contact number.')
      .max(25, 'Contact number is too long.'),
    fromDate: dateStringSchema,
    returnDate: dateStringSchema,
    pickupTime: timeStringSchema,
    destinationAddress: z
      .string({ error: 'Destination / travel location is required.' })
      .trim()
      .min(2, 'Enter the destination or travel location.')
      .max(500, 'Destination must be 500 characters or fewer.'),
    pickupAddress: blankToUndefined(
      z.string().trim().max(500, 'Pickup location must be 500 characters or fewer.').optional()
    ),
    vehicleId: blankToUndefined(objectId.optional()),
    estimatedFare: z.preprocess(
      (value) => (value === '' || value === null || value === undefined ? undefined : value),
      z.coerce.number().min(0, 'Fare cannot be negative.').max(10000000).optional()
    ),
    paymentMethod: blankToUndefined(z.enum(PAYMENT_METHOD_VALUES).optional()),
    bookingStatus: blankToUndefined(
      z.enum([BOOKING_STATUS.PENDING, BOOKING_STATUS.CONFIRMED]).optional()
    ),
    specialInstructions: blankToUndefined(
      z.string().trim().max(500, 'Notes must be 500 characters or fewer.').optional()
    ),
  })
  .superRefine((data, ctx) => {
    if (data.returnDate < data.fromDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['returnDate'],
        message: 'Return date must be on or after the From date.',
      });
    }
  });

const listCallBookingsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  bookingStatus: blankToUndefined(z.enum(BOOKING_STATUS_VALUES).optional()),
  customerId: blankToUndefined(objectId.optional()),
  search: z.string().trim().max(160).optional(),
});

const listCallCustomersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(160).optional(),
  onlyRepeat: z.preprocess(
    (value) => (value === undefined || value === '' ? undefined : value),
    z
      .enum(['true', 'false'])
      .optional()
      .transform((value) => value === 'true')
  ),
});

const identifyCustomerQuerySchema = z.object({
  phone: z.string().trim().min(1, 'Phone number is required.').max(30),
});

const searchCustomersQuerySchema = z.object({
  q: z.string().trim().max(100).default(''),
  limit: z.coerce.number().int().min(1).max(25).default(8),
});

const customerIdParamSchema = z.object({
  customerId: objectId,
});

module.exports = {
  createCallBookingSchema,
  listCallBookingsQuerySchema,
  listCallCustomersQuerySchema,
  identifyCustomerQuerySchema,
  searchCustomersQuerySchema,
  customerIdParamSchema,
};
