'use strict';

const { z } = require('zod');
const {
  VEHICLE_CATEGORY_VALUES,
  FUEL_TYPE_VALUES,
  TRANSMISSION_VALUES,
  AVAILABILITY_STATUS_VALUES,
} = require('../constants/vehicle');

/**
 * Vehicle request schemas.
 *
 * A multipart body arrives with every field as a string, so numbers and
 * booleans are coerced here rather than parsed in the controller. `features`
 * accepts either a JSON array or a comma-separated string, because an HTML
 * form cannot send an array and a JSON client should not have to pretend it is
 * one.
 */

const objectId = z
  .string()
  .trim()
  .regex(/^[a-f\d]{24}$/i, 'Not a valid id.');

/** Coerces "" to undefined, so an untouched optional form field is absent. */
const optionalString = (max) =>
  z.preprocess(
    (value) => (value === '' || value === null ? undefined : value),
    z.string().trim().max(max).optional()
  );

/** Optional number that tolerates an empty form field. */
const optionalNumber = (options = {}) =>
  z.preprocess(
    (value) => (value === '' || value === null || value === undefined ? undefined : value),
    z.coerce.number({ error: 'Must be a number.' }).min(options.min ?? 0).optional()
  );

const optionalDate = z.preprocess(
  (value) => (value === '' || value === null ? undefined : value),
  z.coerce.date({ error: 'Not a valid date.' }).optional()
);

const requiredNumber = (requiredMessage, invalidMessage) =>
  z.preprocess(
    (value) => (value === undefined ? undefined : Number(value)),
    z.number({
      error: (issue) => (issue.input === undefined ? requiredMessage : invalidMessage),
    })
  );

/**
 * `features` from three possible shapes: a real array (JSON client), a JSON
 * string (form field holding JSON), or a comma-separated list (plain form).
 */
const featuresInput = z.preprocess((value) => {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value;

  const text = String(value).trim();
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      // Not valid JSON after all; fall through to the comma split.
    }
  }
  return text.split(',');
}, z.array(z.string().trim().max(60)).max(30, 'At most 30 features.').default([]));

/**
 * Booleans from a form, where an unchecked box sends nothing and a checked one
 * may send "on", "true" or "1".
 */
const optionalBoolean = z.preprocess((value) => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
}, z.boolean().optional());

const currentYear = new Date().getFullYear();

const baseVehicleFields = {
  name: z
    .string({ error: 'Vehicle name is required.' })
    .trim()
    .min(2, 'Enter a name for this vehicle.')
    .max(80),

  brand: z
    .string({ error: 'Brand is required.' })
    .trim()
    .min(1, 'Brand is required.')
    .max(60),

  model: z
    .string({ error: 'Model is required.' })
    .trim()
    .min(1, 'Model is required.')
    .max(60),

  year: requiredNumber('Year is required.', 'Year must be a number.').pipe(
    z
      .number()
      .int('Year must be a whole number.')
      .min(1980, 'Year must be 1980 or later.')
      .max(currentYear + 1, `Year cannot be later than ${currentYear + 1}.`)
  ),

  category: z.enum(VEHICLE_CATEGORY_VALUES, {
    error: () => `Category must be one of: ${VEHICLE_CATEGORY_VALUES.join(', ')}.`,
  }),

  registrationNumber: z
    .string({ error: 'Registration number is required.' })
    .trim()
    .min(4, 'Registration number is too short.')
    .max(20, 'Registration number is too long.')
    // Normalised to uppercase without spaces or hyphens by the model hook.
    .regex(/^[A-Za-z0-9\s-]+$/, 'Registration number can only contain letters, numbers, spaces and hyphens.'),

  seatingCapacity: requiredNumber(
    'Seating capacity is required.',
    'Seating capacity must be a number.'
  ).pipe(
    z
      .number()
      .int('Seating capacity must be a whole number.')
      .min(1, 'Seating capacity must be at least 1.')
      .max(80, 'Seating capacity cannot exceed 80.')
  ),

  fuelType: z.enum(FUEL_TYPE_VALUES, {
    error: () => `Fuel type must be one of: ${FUEL_TYPE_VALUES.join(', ')}.`,
  }),

  transmission: z.enum(TRANSMISSION_VALUES, {
    error: () => `Transmission must be one of: ${TRANSMISSION_VALUES.join(', ')}.`,
  }),

  description: optionalString(2000),
  features: featuresInput,

  pricePerDay: requiredNumber(
    'Price per day is required.',
    'Price per day must be a number.'
  ).pipe(z.number().min(0, 'Price per day cannot be negative.')),

  pricePerKm: optionalNumber(),
  securityDeposit: optionalNumber(),

  availabilityStatus: z
    .enum(AVAILABILITY_STATUS_VALUES, {
      error: () => `Availability must be one of: ${AVAILABILITY_STATUS_VALUES.join(', ')}.`,
    })
    .optional(),

  // Links this car to the bookable category the existing fare logic prices.
  vehicleTypeId: z.preprocess(
    (value) => (value === '' || value === null ? undefined : value),
    objectId.optional()
  ),

  isActive: optionalBoolean,
  registrationExpiryDate: optionalDate,
  insuranceExpiryDate: optionalDate,
  notes: optionalString(1000),
};

const createVehicleSchema = z.object(baseVehicleFields);

/**
 * Update is a partial: an admin editing only the price should not have to
 * resend the whole document, and `.partial()` keeps every field's own rules.
 */
const updateVehicleSchema = z
  .object(baseVehicleFields)
  .partial()
  .refine((data) => Object.keys(data).length > 0, {
    message: 'Send at least one field to update.',
  });

const listVehiclesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  category: z.enum(VEHICLE_CATEGORY_VALUES).optional(),
  availabilityStatus: z.enum(AVAILABILITY_STATUS_VALUES).optional(),
  fuelType: z.enum(FUEL_TYPE_VALUES).optional(),
  transmission: z.enum(TRANSMISSION_VALUES).optional(),
  isActive: optionalBoolean,
  vehicleTypeId: z.preprocess(
    (value) => (value === '' || value === null ? undefined : value),
    objectId.optional()
  ),
  search: z.string().trim().max(160).optional(),
  minPricePerDay: optionalNumber(),
  maxPricePerDay: optionalNumber(),
  sortBy: z
    .enum(['createdAt', 'name', 'pricePerDay', 'year', 'brand', 'availabilityStatus'])
    .default('createdAt'),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
});

const vehicleIdParamSchema = z.object({
  vehicleId: objectId,
});

const imageIdParamSchema = z.object({
  vehicleId: objectId,
  imageId: objectId,
});

/** Reorder takes the full list of image ids in their new order. */
const reorderImagesSchema = z.object({
  imageIds: z
    .array(objectId, { error: 'Send the image ids in their new order.' })
    .min(1, 'Send at least one image id.')
    .max(10),
});

const updateAvailabilitySchema = z.object({
  availabilityStatus: z.enum(AVAILABILITY_STATUS_VALUES, {
    error: () => `Availability must be one of: ${AVAILABILITY_STATUS_VALUES.join(', ')}.`,
  }),
});

/** Public fleet listing, for the customer app. */
const publicVehiclesQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    category: z.enum(VEHICLE_CATEGORY_VALUES).optional(),
    vehicleTypeId: z.preprocess(
      (value) => (value === '' || value === null ? undefined : value),
      objectId.optional()
    ),
    // Hides vehicles that are booked or under maintenance.
    availableOnly: optionalBoolean,

    /**
     * Narrows the list to vehicles actually free for a hire period, which is a
     * different question from `availableOnly` - see the controller. Both halves
     * are needed; one on its own is ignored rather than guessed at.
     */
    availableFrom: optionalDate,
    availableTo: optionalDate,

    sortBy: z.enum(['pricePerDay', 'seatingCapacity', 'year', 'name']).default('pricePerDay'),
    sortDir: z.enum(['asc', 'desc']).default('asc'),
  })
  .refine(
    (data) =>
      Boolean(data.availableFrom) === Boolean(data.availableTo),
    {
      message: 'Send both availableFrom and availableTo, or neither.',
      path: ['availableTo'],
    }
  )
  .refine(
    (data) =>
      !data.availableFrom ||
      !data.availableTo ||
      data.availableTo.getTime() > data.availableFrom.getTime(),
    { message: 'availableTo must be after availableFrom.', path: ['availableTo'] }
  );

/** The date window a calendar asks about. Both ends optional; defaults apply. */
const vehicleAvailabilityQuerySchema = z
  .object({
    from: optionalDate,
    to: optionalDate,
  })
  .refine(
    (data) => !data.from || !data.to || data.to.getTime() >= data.from.getTime(),
    { message: 'The end of the range must not be before its start.', path: ['to'] }
  );

module.exports = {
  createVehicleSchema,
  updateVehicleSchema,
  listVehiclesQuerySchema,
  vehicleIdParamSchema,
  imageIdParamSchema,
  reorderImagesSchema,
  updateAvailabilitySchema,
  publicVehiclesQuerySchema,
  vehicleAvailabilityQuerySchema,
};
