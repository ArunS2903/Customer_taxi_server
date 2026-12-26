'use strict';

const { z } = require('zod');
const {
  PAYMENT_METHOD_VALUES,
  HIRE_PAYMENT_METHODS,
  HIRE_LIMITS,
  OTP_PURPOSE_VALUES,
  CANCELLATION_REASONS,
  ADDRESS_LABEL,
} = require('../constants/domain');

/**
 * Request schemas. Every schema is `.strict()` by default via zod's object
 * stripping, so unknown keys are dropped rather than passed through to Mongoose.
 *
 * Phone numbers are accepted loosely here and normalised to E.164 by
 * utils/phone.js inside the controller, so that "9876543210",
 * "+91 98765 43210" and "098765 43210" all reach the same account.
 */

const phoneInput = z
  .string({ error: 'Mobile number is required.' })
  .trim()
  .min(7, 'Mobile number is too short.')
  .max(20, 'Mobile number is too long.');

const emailInput = z
  .string({ error: 'Email address is required.' })
  .trim()
  .toLowerCase()
  .email('Enter a valid email address.')
  .max(160);

const passwordInput = z
  .string({ error: 'Password is required.' })
  .min(8, 'Password must be at least 8 characters.')
  .max(128, 'Password must be 128 characters or fewer.');

const fullNameInput = z
  .string({ error: 'Full name is required.' })
  .trim()
  .min(2, 'Enter your full name.')
  .max(80, 'Name must be 80 characters or fewer.')
  .regex(/^[\p{L}\p{M}\s.'-]+$/u, 'Name can only contain letters, spaces, apostrophes and hyphens.');

const otpCodeInput = z
  .string({ error: 'Enter the code we sent you.' })
  .trim()
  .regex(/^\d{4,8}$/, 'The code should be 4 to 8 digits.');

const latitude = z
  .number({
    error: (issue) => (issue.input === undefined ? 'Latitude is required.' : 'Latitude must be a number.'),
  })
  .min(-90, 'Latitude is out of range.')
  .max(90, 'Latitude is out of range.');

const longitude = z
  .number({
    error: (issue) => (issue.input === undefined ? 'Longitude is required.' : 'Longitude must be a number.'),
  })
  .min(-180, 'Longitude is out of range.')
  .max(180, 'Longitude is out of range.');

const objectId = z
  .string()
  .trim()
  .regex(/^[a-f\d]{24}$/i, 'Not a valid id.');

const placeInput = z.object({
  address: z
    .string({ error: 'Address is required.' })
    .trim()
    .min(3, 'Address is too short.')
    .max(500, 'Address is too long.'),
  latitude,
  longitude,
  placeId: z.string().trim().max(200).optional(),
});

// --- Authentication ---------------------------------------------------------

/**
 * Registration accepts a phone, an email, or both, but needs at least one.
 * A password is required for email-only signups; mobile+OTP signups may omit
 * it and sign in with one-time codes (and optionally set a password later).
 */
const registerSchema = z
  .object({
    fullName: fullNameInput,
    phone: phoneInput.optional(),
    email: emailInput.optional(),
    password: passwordInput.optional(),
    confirmPassword: z.string().optional(),
    // Issued by POST /auth/verify-otp. Required when the deployment verifies
    // the identifier before allowing the account to be created.
    verificationToken: z.string().trim().max(200).optional(),
    fcmToken: z.string().trim().max(500).optional(),
    platform: z.enum(['android', 'ios', 'web']).optional(),
  })
  .refine((data) => data.phone || data.email, {
    message: 'Enter a mobile number or an email address.',
    path: ['phone'],
  })
  .refine((data) => data.phone || data.password, {
    message: 'Password is required.',
    path: ['password'],
  })
  .refine((data) => !data.confirmPassword || data.confirmPassword === data.password, {
    message: 'Passwords do not match.',
    path: ['confirmPassword'],
  });

/** Login by phone+password, email+password, or phone+OTP. */
const loginSchema = z
  .object({
    phone: phoneInput.optional(),
    email: emailInput.optional(),
    password: z.string().max(128).optional(),
    otp: otpCodeInput.optional(),
    fcmToken: z.string().trim().max(500).optional(),
    platform: z.enum(['android', 'ios', 'web']).optional(),
  })
  .refine((data) => data.phone || data.email, {
    message: 'Enter your mobile number or email address.',
    path: ['phone'],
  })
  .refine((data) => data.password || data.otp, {
    message: 'Enter your password, or request a one-time code.',
    path: ['password'],
  })
  .refine((data) => !(data.otp && !data.phone), {
    message: 'One-time codes are sent to your mobile number.',
    path: ['phone'],
  });

const sendOtpSchema = z
  .object({
    phone: phoneInput.optional(),
    email: emailInput.optional(),
    purpose: z.enum(OTP_PURPOSE_VALUES, {
      error: () => `Purpose must be one of: ${OTP_PURPOSE_VALUES.join(', ')}.`,
    }),
  })
  .refine((data) => data.phone || data.email, {
    message: 'Enter a mobile number or an email address.',
    path: ['phone'],
  });

const verifyOtpSchema = z
  .object({
    phone: phoneInput.optional(),
    email: emailInput.optional(),
    purpose: z.enum(OTP_PURPOSE_VALUES),
    otp: otpCodeInput,
    // Present when verifying an OTP that should also log the customer in.
    fcmToken: z.string().trim().max(500).optional(),
    platform: z.enum(['android', 'ios', 'web']).optional(),
  })
  .refine((data) => data.phone || data.email, {
    message: 'Enter a mobile number or an email address.',
    path: ['phone'],
  });

const refreshTokenSchema = z.object({
  refreshToken: z.string({ error: 'Refresh token is required.' }).trim().min(16),
});

const logoutSchema = z.object({
  refreshToken: z.string().trim().min(16).optional(),
  // Drops the FCM token so a signed-out device stops receiving pushes.
  fcmToken: z.string().trim().max(500).optional(),
  allDevices: z.boolean().optional(),
});

const forgotPasswordSchema = z
  .object({
    phone: phoneInput.optional(),
    email: emailInput.optional(),
  })
  .refine((data) => data.phone || data.email, {
    message: 'Enter your mobile number or email address.',
    path: ['phone'],
  });

const resetPasswordSchema = z
  .object({
    phone: phoneInput.optional(),
    email: emailInput.optional(),
    verificationToken: z
      .string({ error: 'Verify the code we sent you first.' })
      .trim()
      .min(16),
    password: passwordInput,
    confirmPassword: z.string().optional(),
  })
  .refine((data) => data.phone || data.email, {
    message: 'Enter your mobile number or email address.',
    path: ['phone'],
  })
  .refine((data) => !data.confirmPassword || data.confirmPassword === data.password, {
    message: 'Passwords do not match.',
    path: ['confirmPassword'],
  });

// --- Customer ---------------------------------------------------------------

const updateProfileSchema = z
  .object({
    fullName: fullNameInput.optional(),
    // Changing a verified identifier needs a fresh OTP verification token; the
    // controller enforces that, the schema only carries it.
    email: emailInput.optional(),
    phone: phoneInput.optional(),
    verificationToken: z.string().trim().max(200).optional(),
  })
  .refine((data) => Object.keys(data).length > 0, { message: 'Nothing to update.' });

const changePasswordSchema = z
  .object({
    currentPassword: z.string().max(128).optional(),
    newPassword: passwordInput,
    confirmPassword: z.string().optional(),
  })
  .refine((data) => !data.confirmPassword || data.confirmPassword === data.newPassword, {
    message: 'Passwords do not match.',
    path: ['confirmPassword'],
  })
  .refine((data) => data.currentPassword !== data.newPassword, {
    message: 'Your new password must be different from the current one.',
    path: ['newPassword'],
  });

const savedAddressSchema = z.object({
  label: z
    .string()
    .trim()
    .max(40)
    .default(ADDRESS_LABEL.OTHER),
  address: z.string().trim().min(3, 'Address is too short.').max(300),
  latitude,
  longitude,
  placeId: z.string().trim().max(200).optional(),
});

const notificationPrefsSchema = z
  .object({
    push: z.boolean().optional(),
    email: z.boolean().optional(),
    sms: z.boolean().optional(),
    promotions: z.boolean().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, { message: 'Nothing to update.' });

const registerDeviceSchema = z.object({
  fcmToken: z.string({ error: 'FCM token is required.' }).trim().min(10).max(500),
  platform: z.enum(['android', 'ios', 'web']).default('android'),
});

const deleteAccountSchema = z.object({
  reason: z.string().trim().max(500).optional(),
  // Typed confirmation, so an accidental call cannot start a deletion.
  confirm: z.literal(true, {
    error: 'Set confirm to true to request account deletion.',
  }),
});

// --- Fare and booking -------------------------------------------------------

const fareEstimateSchema = z.object({
  // Omit to price every active category (the vehicle selection screen).
  vehicleTypeId: objectId.optional(),
  pickup: placeInput,
  destination: placeInput,
});

/** An ISO 8601 instant. */
const isoDateTime = z
  .string()
  .datetime({ offset: true, message: 'Must be an ISO 8601 timestamp.' })
  .or(z.string().datetime({ message: 'Must be an ISO 8601 timestamp.' }));

/**
 * The hire period.
 *
 * The limits are re-stated in hire.service so that nothing creating a booking
 * can skip them, but they are checked here too: a client deserves a field-level
 * error on the date it got wrong, not a generic conflict.
 */
const hirePeriodFields = {
  startAt: isoDateTime,
  endAt: isoDateTime,
};

function refineHirePeriod(schema) {
  return schema
    .refine(
      (data) =>
        data.startAt === undefined ||
        data.endAt === undefined ||
        new Date(data.endAt).getTime() > new Date(data.startAt).getTime(),
      { message: 'The return date must be after the pickup date.', path: ['endAt'] }
    )
    .refine(
      (data) =>
        data.startAt === undefined ||
        new Date(data.startAt).getTime() >=
          Date.now() - HIRE_LIMITS.START_GRACE_MINUTES * 60 * 1000,
      { message: 'The pickup date cannot be in the past.', path: ['startAt'] }
    )
    .refine(
      (data) => {
        if (data.startAt === undefined || data.endAt === undefined) return true;
        const ms = new Date(data.endAt).getTime() - new Date(data.startAt).getTime();
        const days = Math.max(1, Math.ceil(ms / (24 * 60 * 60 * 1000)));
        return days <= HIRE_LIMITS.MAX_DAYS;
      },
      {
        message: `A hire can run for at most ${HIRE_LIMITS.MAX_DAYS} days.`,
        path: ['endAt'],
      }
    );
}

/**
 * Creating a booking: one vehicle, one period, one payment method.
 *
 * `vehicleTypeId` is gone from the request. A booking is a specific vehicle
 * now, and the category is derived from it server-side - letting a client send
 * both would allow a car to be booked under someone else's category.
 *
 * Note what is *not* here: no amount, no day count, no daily rate. All three
 * come from the vehicle and the dates, so a client cannot propose a price.
 */
const createBookingSchema = refineHirePeriod(
  z.object({
    vehicleId: objectId,
    ...hirePeriodFields,

    // Travel details. Still required: "where is the car going" is the first
    // operational question about any hire.
    pickup: placeInput,
    destination: placeInput,

    paymentMethod: z.enum(HIRE_PAYMENT_METHODS, {
      error: () => `Payment method must be one of: ${HIRE_PAYMENT_METHODS.join(', ')}.`,
    }),

    specialInstructions: z.string().trim().max(500).optional(),

    /** Where the booking originated. Defaults to `customer_app` server-side. */
    source: z.enum(['customer_app', 'customer_web']).optional(),

    /**
     * Deduplicates repeat submissions. The client generates a UUID per booking
     * attempt and reuses it across retries - see BookingRepository in the app.
     */
    idempotencyKey: z.string().trim().min(8).max(100).optional(),
  })
);

/** Pricing a hire before committing to it. Same period rules, no payment. */
const hireQuoteSchema = refineHirePeriod(
  z.object({
    vehicleId: objectId,
    ...hirePeriodFields,
  })
);

/**
 * The transaction reference from a GPay receipt.
 *
 * A UPI UTR is twelve digits, but bank references reaching a customer's receipt
 * are not always that, so the rule is deliberately looser than "12 digits" and
 * only insists on something that could plausibly be looked up: alphanumeric, no
 * spaces, long enough not to be a typo. Being too strict here would block a
 * genuine payment from being recorded at all.
 */
const paymentReferenceSchema = z.object({
  transactionId: z
    .string({ error: 'Enter the UPI transaction ID from your payment receipt.' })
    .trim()
    .min(6, 'That reference looks too short. Check your payment receipt.')
    .max(30, 'That reference looks too long. Check your payment receipt.')
    .regex(/^[A-Za-z0-9]+$/, 'The reference should contain only letters and numbers.')
    .transform((value) => value.toUpperCase()),
});

/**
 * The Completed / Confirm Paid acknowledgements. Two fixed verbs rather than a
 * free string, so the booking document can only ever grow the two timestamps
 * the model declares.
 */
const paymentAcknowledgementSchema = z.object({
  action: z.enum(['completed', 'confirm_paid'], {
    error: () => 'Action must be "completed" or "confirm_paid".',
  }),
});

const razorpayPaymentVerificationSchema = z.object({
  orderId: z.string().trim().min(1).max(64),
  paymentId: z.string().trim().min(1).max(64),
  signature: z.string().trim().regex(/^[a-f\d]{64}$/i),
});

const cancelBookingSchema = z.object({
  reason: z
    .string({ error: 'Choose a reason for cancelling.' })
    .trim()
    .min(2)
    .max(200)
    .refine((value) => CANCELLATION_REASONS.includes(value) || value.length >= 3, {
      message: 'Choose one of the listed reasons, or describe your own.',
    }),
  remarks: z.string().trim().max(500).optional(),
});

const listBookingsQuerySchema = z.object({
  tab: z.enum(['upcoming', 'active', 'completed', 'cancelled', 'all']).optional(),
  status: z.string().trim().max(40).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});

const listNotificationsQuerySchema = z.object({
  unreadOnly: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

const bookingIdParamSchema = z.object({
  bookingId: objectId,
});

const addressIdParamSchema = z.object({
  addressId: objectId,
});

const notificationIdParamSchema = z.object({
  notificationId: objectId,
});

module.exports = {
  registerSchema,
  loginSchema,
  sendOtpSchema,
  verifyOtpSchema,
  refreshTokenSchema,
  logoutSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  updateProfileSchema,
  changePasswordSchema,
  savedAddressSchema,
  notificationPrefsSchema,
  registerDeviceSchema,
  deleteAccountSchema,
  fareEstimateSchema,
  createBookingSchema,
  hireQuoteSchema,
  paymentReferenceSchema,
  paymentAcknowledgementSchema,
  razorpayPaymentVerificationSchema,
  cancelBookingSchema,
  listBookingsQuerySchema,
  listNotificationsQuerySchema,
  bookingIdParamSchema,
  addressIdParamSchema,
  notificationIdParamSchema,
};
