'use strict';

const { z } = require('zod');
const { DRIVER_STATUS_VALUES, DRIVER_ID_PATTERN } = require('../constants/driver');

/**
 * Driver request schemas.
 *
 * Driver requests are JSON rather than multipart - there are no photographs on
 * a driver record - so unlike validators/vehicle.js these schemas do not have
 * to coerce every field from a string. The empty-string preprocessing stays,
 * because a browser form sends `""` for a field the operator left alone and
 * that must read as "absent", not as "set it to blank".
 *
 * Phone numbers are accepted loosely here and normalised to E.164 by
 * utils/phone.js inside the controller, exactly as the customer schemas do, so
 * `9876543210`, `+91 98765 43210` and `098765 43210` all reach one record.
 */

const objectId = z
  .string()
  .trim()
  .regex(/^[a-f\d]{24}$/i, 'Not a valid id.');

/** Coerces "" and null to undefined, so an untouched optional field is absent. */
const blankToUndefined = (schema) =>
  z.preprocess((value) => (value === '' || value === null ? undefined : value), schema);

const optionalString = (max) => blankToUndefined(z.string().trim().max(max).optional());

const optionalDate = blankToUndefined(
  z.coerce.date({ invalid_type_error: 'Not a valid date.' }).optional()
);

const phoneInput = z
  .string()
  .trim()
  .min(7, 'Mobile number is too short.')
  .max(20, 'Mobile number is too long.');

/** Booleans from a form, where a checked box may send "on", "true" or "1". */
const optionalBoolean = z.preprocess((value) => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
}, z.boolean().optional());

const baseDriverFields = {
  /**
   * Optional on create: left blank, the controller generates the next code in
   * the sequence. The pattern is applied after uppercasing, so an operator may
   * type `drv-12` and still pass.
   */
  driverId: blankToUndefined(
    z
      .string()
      .trim()
      .min(2, 'A driver ID needs at least 2 characters.')
      .max(20, 'A driver ID can be at most 20 characters.')
      .transform((value) => value.toUpperCase().replace(/\s/g, ''))
      .refine((value) => DRIVER_ID_PATTERN.test(value), {
        message: 'Use letters, numbers and hyphens only, for example DRV-0007.',
      })
      .optional()
  ),

  fullName: z
    .string({ required_error: "The driver's name is required." })
    .trim()
    .min(2, "Enter the driver's full name.")
    .max(80),

  phone: phoneInput,
  alternatePhone: blankToUndefined(phoneInput.optional()),

  email: blankToUndefined(
    z.string().trim().toLowerCase().email('Enter a valid email address.').max(160).optional()
  ),

  licenceNumber: z
    .string({ required_error: 'Licence number is required.' })
    .trim()
    .min(4, 'Licence number is too short.')
    .max(24, 'Licence number is too long.')
    // Normalised to uppercase without spaces or hyphens by the model hook.
    .regex(
      /^[A-Za-z0-9\s-]+$/,
      'Licence number can only contain letters, numbers, spaces and hyphens.'
    ),

  licenceExpiryDate: optionalDate,
  dateOfBirth: optionalDate,
  joinedOn: optionalDate,

  address: optionalString(300),
  city: optionalString(80),

  experienceYears: blankToUndefined(
    z.coerce
      .number({ invalid_type_error: 'Years of experience must be a number.' })
      .min(0, 'Years of experience cannot be negative.')
      .max(60, 'Enter 60 years or fewer.')
      .optional()
  ),

  status: blankToUndefined(
    z
      .enum(DRIVER_STATUS_VALUES, {
        errorMap: () => ({
          message: `Status must be one of: ${DRIVER_STATUS_VALUES.join(', ')}.`,
        }),
      })
      .optional()
  ),

  /** The car this driver normally takes out; checked against the fleet. */
  assignedVehicleId: blankToUndefined(objectId.optional()),

  emergencyContactName: optionalString(80),
  emergencyContactPhone: blankToUndefined(phoneInput.optional()),

  notes: optionalString(1000),
  isActive: optionalBoolean,
};

const createDriverSchema = z.object(baseDriverFields);

/**
 * On update, a blank value means "clear this", not "leave it alone".
 *
 * That distinction only exists on update. On create there is nothing to clear,
 * so `""` collapsing to undefined is right there and wrong here: an admin who
 * empties the licence expiry box and saves expects it gone, and mapping the
 * blank to undefined would silently keep the old date.
 *
 * Only fields that can genuinely hold nothing are made clearable this way.
 */
const clearable = (schema) =>
  z.preprocess((value) => (value === '' ? null : value), schema.nullable().optional());

/**
 * Update is a partial: an admin changing only a phone number should not have
 * to resend the whole record, and `.partial()` keeps every field's own rules.
 */
const updateDriverSchema = z
  .object({
    ...baseDriverFields,

    /**
     * The free-text fields take `""` at face value on update rather than
     * reading it as absent: these are stored as an empty string, not as null,
     * so emptying the address box and saving has to send the empty string
     * through for the address to actually be removed.
     */
    address: z.string().trim().max(300).optional(),
    city: z.string().trim().max(80).optional(),
    emergencyContactName: z.string().trim().max(80).optional(),
    notes: z.string().trim().max(1000).optional(),

    assignedVehicleId: clearable(objectId),
    alternatePhone: clearable(phoneInput),
    emergencyContactPhone: clearable(phoneInput),
    email: clearable(z.string().trim().toLowerCase().email('Enter a valid email address.').max(160)),
    licenceExpiryDate: clearable(z.coerce.date({ invalid_type_error: 'Not a valid date.' })),
    dateOfBirth: clearable(z.coerce.date({ invalid_type_error: 'Not a valid date.' })),
    joinedOn: clearable(z.coerce.date({ invalid_type_error: 'Not a valid date.' })),
    experienceYears: clearable(
      z.coerce
        .number({ invalid_type_error: 'Years of experience must be a number.' })
        .min(0, 'Years of experience cannot be negative.')
        .max(60, 'Enter 60 years or fewer.')
    ),
  })
  .partial()
  .refine((data) => Object.keys(data).length > 0, {
    message: 'Send at least one field to update.',
  });

const listDriversQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(DRIVER_STATUS_VALUES).optional(),
  isActive: optionalBoolean,
  assignedVehicleId: blankToUndefined(objectId.optional()),
  // "true" narrows to drivers with no car assigned, which is how a dispatcher
  // finds somebody to hand a vehicle to.
  unassigned: optionalBoolean,
  search: z.string().trim().max(160).optional(),
  sortBy: z
    .enum(['createdAt', 'fullName', 'driverId', 'status', 'licenceExpiryDate', 'rating'])
    .default('createdAt'),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
});

/**
 * The route param is `:id`, not `:vehicleId`-style `:driverId`, precisely
 * because `driverId` already means the printable code on this resource. The
 * path carries the Mongo id.
 */
const driverParamSchema = z.object({
  id: objectId,
});

const updateStatusSchema = z.object({
  status: z.enum(DRIVER_STATUS_VALUES, {
    errorMap: () => ({ message: `Status must be one of: ${DRIVER_STATUS_VALUES.join(', ')}.` }),
  }),
});

module.exports = {
  createDriverSchema,
  updateDriverSchema,
  listDriversQuerySchema,
  driverParamSchema,
  updateStatusSchema,
};
