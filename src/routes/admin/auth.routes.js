'use strict';

const express = require('express');
const controller = require('../../controllers/admin/auth.controller');
const { validate } = require('../../middleware/validate');
const { requireAdmin } = require('../../middleware/adminAuth');
const { adminLoginLimiter, adminOtpLimiter } = require('../../middleware/rateLimit');
const schemas = require('../../validators/admin');

const router = express.Router();

/**
 * POST /admin/auth/signup
 * Body: { name, username, email, password }
 *
 * Creates a pending, unverified admin and emails a code. The address must be
 * listed in ADMIN_ALLOWED_EMAILS; an empty list closes sign-up entirely.
 */
router.post('/signup', adminOtpLimiter, validate(schemas.signupSchema), controller.signup);

/**
 * POST /admin/auth/signup-eligibility - Body: { email }
 *
 * Whether this address may create an account, which is what decides if the
 * sign-in page offers its "Create one" link. POST rather than GET so the
 * address does not end up in access logs; rate limited, because it answers a
 * question about a specific address. See the controller for the trade-off.
 */
router.post(
  '/signup-eligibility',
  adminLoginLimiter,
  validate(schemas.signupEligibilitySchema),
  controller.signupEligibility
);

/**
 * POST /admin/auth/verify-otp
 * Body: { email, otp }
 *
 * Completes sign-up. The first verified account becomes an active super_admin
 * and is handed a session; every later one lands in `pending` for approval.
 */
router.post('/verify-otp', adminLoginLimiter, validate(schemas.verifyOtpSchema), controller.verifyOtp);

/** POST /admin/auth/resend-otp - Body: { email }. Neutral response. */
router.post('/resend-otp', adminOtpLimiter, validate(schemas.resendOtpSchema), controller.resendOtp);

/**
 * POST /admin/auth/login
 * Body: { identifier, password } - identifier is a username OR an email.
 *
 * Sets the refresh token as an httpOnly cookie and also returns it in the body
 * as a fallback for browsers that drop the cross-site cookie.
 */
router.post('/login', adminLoginLimiter, validate(schemas.loginSchema), controller.login);

/**
 * POST /admin/auth/refresh - Body: { refreshToken? }
 * Reads the cookie first, falls back to the body. Rotates one-use.
 */
router.post('/refresh', validate(schemas.refreshSchema), controller.refresh);

/** POST /admin/auth/logout - Body: { refreshToken? }. Works without a live access token. */
router.post('/logout', validate(schemas.logoutSchema), controller.logout);

/** POST /admin/auth/forgot-password - Body: { email }. Neutral response. */
router.post(
  '/forgot-password',
  adminOtpLimiter,
  validate(schemas.forgotPasswordSchema),
  controller.forgotPassword
);

/**
 * POST /admin/auth/verify-reset-otp - Body: { email, otp }
 * Returns the one-use verificationToken that /reset-password requires.
 */
router.post(
  '/verify-reset-otp',
  adminLoginLimiter,
  validate(schemas.verifyOtpSchema),
  controller.verifyResetOtp
);

/** POST /admin/auth/reset-password - Body: { email, verificationToken, password } */
router.post(
  '/reset-password',
  adminLoginLimiter,
  validate(schemas.resetPasswordSchema),
  controller.resetPassword
);

/** GET /admin/auth/me - the signed-in admin. */
router.get('/me', requireAdmin, controller.me);

/** GET /admin/auth/password-policy - the rule list the UI renders as a checklist. */
router.get('/password-policy', controller.passwordPolicy);

module.exports = router;
