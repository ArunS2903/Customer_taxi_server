'use strict';

const { z } = require('zod');
const {
  ADMIN_ROLE_VALUES,
  ADMIN_STATUS_VALUES,
  ACTIVITY_ACTION_VALUES,
  AUDIT_ACTION_VALUES,
} = require('../constants/admin');
const { CUSTOMER_STATUS_VALUES } = require('../constants/domain');
const { checkAdminPassword, MAX_LENGTH } = require('../utils/adminPasswordPolicy');

/**
 * Request schemas for /admin/*, in the same style as validators/index.js: zod
 * strips unknown keys, so a caller cannot smuggle `role: "super_admin"` into a
 * sign-up body by adding it to the JSON.
 *
 * The password rule is the one in utils/adminPasswordPolicy.js, so the message
 * the API returns and the checklist the UI renders can never disagree.
 */

const emailInput = z
  .string({ error: 'Email address is required.' })
  .trim()
  .toLowerCase()
  .email('Enter a valid email address.')
  .max(160);

const usernameInput = z
  .string({ error: 'Username is required.' })
  .trim()
  .toLowerCase()
  .min(3, 'Username must be at least 3 characters.')
  .max(32, 'Username must be 32 characters or fewer.')
  .regex(
    /^[a-z0-9._-]+$/,
    'Username can only contain letters, numbers, dots, underscores and hyphens.'
  );

const nameInput = z
  .string({ error: 'Full name is required.' })
  .trim()
  .min(2, 'Enter the full name.')
  .max(80, 'Name must be 80 characters or fewer.')
  .regex(/^[\p{L}\p{M}\s.'-]+$/u, 'Name can only contain letters, spaces, apostrophes and hyphens.');

/** Enforces the shared policy and reports the first unmet rule by name. */
const passwordInput = z
  .string({ error: 'Password is required.' })
  .max(MAX_LENGTH, `Password must be ${MAX_LENGTH} characters or fewer.`)
  .superRefine((value, ctx) => {
    const result = checkAdminPassword(value);
    if (result.valid) return;

    const messages = {
      length: 'Password must be at least 8 characters.',
      special: 'Password must contain at least one special character, for example ! @ # $ % & *.',
    };

    for (const failed of result.failed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: messages[failed] || 'That password does not meet the policy.',
      });
    }
  });

/**
 * A mobile number in E.164.
 *
 * Normalised here rather than in the controller so the panel, the sign-up form
 * and the API all reject the same strings: spaces, dashes and brackets are
 * stripped, because that is how a number is pasted out of a phone's contact
 * list, but a missing country code is an error rather than a guess - guessing
 * one would quietly store an unreachable number.
 */
const phoneInput = z
  .string()
  .trim()
  .transform((value) => value.replace(/[\s()-]/g, ''))
  .refine(
    (value) => /^\+[1-9]\d{7,14}$/.test(value),
    'Mobile number must include the country code, for example +919876543210.'
  );

const otpCodeInput = z
  .string({ error: 'Enter the code we emailed you.' })
  .trim()
  .regex(/^\d{4,8}$/, 'The code should be 4 to 8 digits.');

const objectId = z
  .string()
  .trim()
  .regex(/^[a-f\d]{24}$/i, 'Not a valid id.');

// --- Authentication ---------------------------------------------------------

/**
 * Sign-up takes one password field; there is no confirmPassword, because the
 * field is visible by default so there is nothing to mistype unseen.
 */
const signupSchema = z.object({
  name: nameInput,
  username: usernameInput,
  email: emailInput,
  // Optional: an account is usable without one, and demanding a mobile number
  // to create one would block a colleague who only has a desk phone.
  phone: phoneInput.optional(),
  password: passwordInput,
});

/** Login accepts a username or an email in the same `identifier` field. */
const loginSchema = z.object({
  identifier: z
    .string({ error: 'Enter your username or email address.' })
    .trim()
    .toLowerCase()
    .min(3, 'Enter your username or email address.')
    .max(160),
  password: z
    .string({ error: 'Password is required.' })
    .min(1, 'Password is required.')
    .max(MAX_LENGTH),
});

const verifyOtpSchema = z.object({
  email: emailInput,
  otp: otpCodeInput,
});

const resendOtpSchema = z.object({
  email: emailInput,
});

const forgotPasswordSchema = z.object({
  email: emailInput,
});

/**
 * Reset takes the one-use verificationToken from POST /verify-otp with
 * purpose=password_reset, so the new password cannot be set by anyone who did
 * not read the emailed code.
 */
const resetPasswordSchema = z.object({
  email: emailInput,
  verificationToken: z
    .string({ error: 'Verify your code first.' })
    .trim()
    .min(10, 'Verify your code first.')
    .max(200),
  password: passwordInput,
});

/** Refresh reads the cookie when the body is empty; both are optional here. */
const refreshSchema = z.object({
  refreshToken: z.string().trim().max(200).optional(),
});

const logoutSchema = z.object({
  refreshToken: z.string().trim().max(200).optional(),
});

// --- Admin Users (super_admin only) -----------------------------------------

const listAdminsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(ADMIN_STATUS_VALUES).optional(),
  role: z.enum(ADMIN_ROLE_VALUES).optional(),
  search: z.string().trim().max(160).optional(),
  sortBy: z.enum(['createdAt', 'name', 'lastLoginAt', 'status']).default('createdAt'),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
});

const adminIdParamSchema = z.object({
  adminId: objectId,
});

const updateAdminStatusSchema = z.object({
  status: z.enum(ADMIN_STATUS_VALUES, {
    error: () => `Status must be one of: ${ADMIN_STATUS_VALUES.join(', ')}.`,
  }),
});

/**
 * Setting or clearing an admin's contact number.
 *
 * `null` clears it, which is why the field is nullable rather than merely
 * optional: an absent key and an explicit null have to mean different things,
 * or there would be no way to remove a number that was entered by mistake.
 */
const updateAdminContactSchema = z.object({
  phone: phoneInput.nullable(),
});

const updateAdminRoleSchema = z.object({
  role: z.enum(ADMIN_ROLE_VALUES, {
    error: () => `Role must be one of: ${ADMIN_ROLE_VALUES.join(', ')}.`,
  }),
});

// --- Admin invitations ------------------------------------------------------

/**
 * Inviting an address to create an account.
 *
 * `role` is accepted but applied only at verification, and never to the first
 * account on a new install - see the admin auth controller. `expiresInDays` is
 * optional because the common case is a single colleague who will sign up this
 * afternoon, not a policy that needs invitations to lapse.
 */
const createInviteSchema = z.object({
  email: emailInput,
  name: z
    .string()
    .trim()
    .min(2, 'Enter the full name.')
    .max(80, 'Name must be 80 characters or fewer.')
    .optional(),
  role: z.enum(ADMIN_ROLE_VALUES).default('admin'),
  note: z.string().trim().max(300).optional(),
  expiresInDays: z.coerce.number().int().min(1).max(365).optional(),
});

const listInvitesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(['pending', 'registered', 'revoked']).optional(),
  search: z.string().trim().max(160).optional(),
});

const inviteIdParamSchema = z.object({
  inviteId: objectId,
});

/** The unauthenticated probe behind the login page's "Create one" link. */
const signupEligibilitySchema = z.object({
  email: emailInput,
});

// --- Activity logs and customers --------------------------------------------

/**
 * Shared date-range coercion. An invalid date string is rejected rather than
 * silently becoming `Invalid Date`, which Mongo would match nothing against.
 */
const dateInput = z.coerce.date({ error: 'Not a valid date.' });

const listActivityQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  action: z.enum(ACTIVITY_ACTION_VALUES).optional(),
  customerId: objectId.optional(),
  from: dateInput.optional(),
  to: dateInput.optional(),
  search: z.string().trim().max(160).optional(),
  sortBy: z.enum(['createdAt', 'action']).default('createdAt'),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
});

const listCustomersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(20),
  status: z.enum(CUSTOMER_STATUS_VALUES).optional(),
  search: z.string().trim().max(160).optional(),

  /**
   * "Signed in within the last N days", which is what the Active Logs page
   * means by an active customer. Separate from `status`, because the two
   * answer different questions - `status=active` is "not blocked", while this
   * is "actually using the app" - and the page shows both at once.
   */
  activeWithin: z.coerce.number().int().min(1).max(365).optional(),

  /** `true` keeps only accounts that have never signed in. */
  neverLoggedIn: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),

  from: dateInput.optional(),
  to: dateInput.optional(),

  sortBy: z
    .enum(['createdAt', 'fullName', 'lastLoginAt', 'loginCount'])
    .default('createdAt'),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
});

const customerIdParamSchema = z.object({
  customerId: objectId,
});

const updateCustomerStatusSchema = z.object({
  // 'active' unblocks, 'suspended' blocks. Mirrors CUSTOMER_STATUS so the
  // customer app's existing suspension handling applies unchanged.
  status: z.enum(['active', 'suspended'], {
    error: () => 'Status must be "active" or "suspended".',
  }),
  reason: z.string().trim().max(300).optional(),
});

const statsQuerySchema = z.object({
  // How many days the activity chart covers.
  days: z.coerce.number().int().min(1).max(365).default(30),
});

/**
 * The admin audit trail behind Admin Users. Super-admin only, so it is
 * validated here but mounted on the user router, which carries that guard.
 */
const listAuditQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  action: z.enum(AUDIT_ACTION_VALUES).optional(),
  adminId: objectId.optional(),
  from: dateInput.optional(),
  to: dateInput.optional(),
  search: z.string().trim().max(160).optional(),
});

/** One customer's own activity, for the detail panel. */
const customerActivityQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const emptyToUndefined = (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value);

const monthParam = z
  .string()
  .trim()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Month must be in YYYY-MM format.');

const dateParam = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format.')
  .refine((value) => {
    const [y, m, d] = value.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
  }, 'Enter a valid calendar date.');

const dashboardReportQuerySchema = z
  .object({
    mode: z.preprocess(emptyToUndefined, z.enum(['all', 'monthly', 'date']).optional()),
    month: z.preprocess(emptyToUndefined, monthParam.optional()),
    from: z.preprocess(emptyToUndefined, dateParam.optional()),
    to: z.preprocess(emptyToUndefined, dateParam.optional()),
  })
  .superRefine((data, ctx) => {
    if (data.from && data.to && data.from > data.to) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['to'],
        message: 'End date must be on or after start date.',
      });
    }
  });

const revenueTrendQuerySchema = z
  .object({
    range: z.preprocess(emptyToUndefined, z.enum(['7d', '30d', '90d', '12m']).optional()),
    mode: z.preprocess(emptyToUndefined, z.enum(['all', 'monthly', 'date']).optional()),
    month: z.preprocess(emptyToUndefined, monthParam.optional()),
    from: z.preprocess(emptyToUndefined, dateParam.optional()),
    to: z.preprocess(emptyToUndefined, dateParam.optional()),
  })
  .superRefine((data, ctx) => {
    if (data.from && data.to && data.from > data.to) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['to'],
        message: 'End date must be on or after start date.',
      });
    }
  });

module.exports = {
  signupSchema,
  loginSchema,
  verifyOtpSchema,
  resendOtpSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  refreshSchema,
  logoutSchema,

  listAdminsQuerySchema,
  adminIdParamSchema,
  updateAdminStatusSchema,
  updateAdminRoleSchema,
  updateAdminContactSchema,

  createInviteSchema,
  listInvitesQuerySchema,
  inviteIdParamSchema,
  signupEligibilitySchema,

  listActivityQuerySchema,
  listCustomersQuerySchema,
  customerIdParamSchema,
  updateCustomerStatusSchema,
  statsQuerySchema,
  listAuditQuerySchema,
  customerActivityQuerySchema,
  dashboardReportQuerySchema,
  revenueTrendQuerySchema,
};
