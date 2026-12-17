'use strict';

const Admin = require('../../models/Admin');
const AdminInvite = require('../../models/AdminInvite');
const ApiError = require('../../utils/ApiError');
const asyncHandler = require('../../utils/asyncHandler');
const logger = require('../../config/logger');
const { env } = require('../../config/env');
const { ok, created } = require('../../utils/ApiResponse');
const { hashPassword, verifyPassword } = require('../../utils/password');
const { assertAdminPassword, describeRules } = require('../../utils/adminPasswordPolicy');
const adminOtpService = require('../../services/adminOtp.service');
const adminTokenService = require('../../services/adminToken.service');
const activityLog = require('../../services/activityLog.service');
const {
  ADMIN_ROLE,
  ADMIN_STATUS,
  ADMIN_OTP_PURPOSE,
  AUDIT_ACTION,
} = require('../../constants/admin');

/**
 * Admin authentication.
 *
 * Who may create an account
 * -------------------------
 * Open sign-up on an admin panel would let anyone become an operator, so three
 * gates stand in front of it:
 *
 *   1. ADMIN_ALLOWED_EMAILS - an allow-list of addresses. An EMPTY list closes
 *      sign-up completely rather than opening it; bootstrapping is the seed
 *      script's job (`npm run seed:admin`), not an open endpoint's.
 *   2. Email ownership, proven by an OTP before the account can be used.
 *   3. Approval. The first account to verify becomes an active super_admin,
 *      because somebody has to be able to approve the rest. Every later
 *      account lands in `pending` until a super_admin approves it.
 *
 * Why the account row exists before verification
 * ----------------------------------------------
 * Sign-up writes the Admin document immediately with status=pending and
 * isEmailVerified=false. That reserves the username and email (so two people
 * cannot race for the same handle while an OTP is in flight) and it means the
 * unverified row is harmless: `canSignIn` requires both ACTIVE and verified,
 * and middleware/adminAuth re-checks on every request.
 *
 * An unverified sign-up can be retried: re-posting /signup for an address that
 * exists but is still unverified updates the pending row and re-sends a code,
 * rather than failing with "username taken" against the caller's own record.
 */

/** Request context for audit rows. */
function contextOf(req) {
  return {
    ip: req.ip,
    userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
  };
}

/**
 * Is this address allowed to register at all?
 *
 * Two independent doors, and an address needs only one of them:
 *
 *   1. ADMIN_ALLOWED_EMAILS, the deployment-level list. This is the bootstrap
 *      - it is how the first account gets in when there is nobody to invite
 *      them - and the emergency door when nobody can sign in to issue an
 *      invitation.
 *   2. A pending AdminInvite, created by a super admin from the Admin Users
 *      page. This is the normal route, and the one the panel can operate
 *      without a server restart.
 *
 * Async because of the second, which is a database read. Everything that calls
 * it awaits it; the signup handler and the eligibility probe below are the
 * only two.
 */
async function isAllowedEmail(email) {
  const normalized = String(email || '').toLowerCase().trim();
  if (!normalized) return false;

  if (env.admin.allowedEmails.includes(normalized)) return true;

  const invite = await AdminInvite.findUsable(normalized);
  return Boolean(invite);
}

/** Whether any route into sign-up is open at all, for the closed-door message. */
async function isSignupOpen() {
  if (env.admin.allowedEmails.length) return true;
  return Boolean(await AdminInvite.exists({ status: 'pending' }));
}

/**
 * Sends the refresh token as an httpOnly cookie and returns the session body.
 *
 * Both paths are populated deliberately. The cookie is the primary carrier and
 * is never readable by JavaScript; the body copy is the fallback for the case
 * where the browser drops a cross-site cookie (strict privacy settings, or a
 * deployment that cannot set SameSite=None). The SPA prefers the cookie and
 * only falls back to the body value if a refresh without it fails.
 */
function sendSession(res, admin, session) {
  res.cookie(env.admin.cookieName, session.refreshToken, adminTokenService.refreshCookieOptions());

  return {
    admin: admin.toPublicJSON(),
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    accessTokenExpiresIn: session.accessTokenExpiresIn,
    refreshTokenExpiresAt: session.refreshTokenExpiresAt,
    tokenType: session.tokenType,
  };
}

function clearSessionCookie(res) {
  const options = adminTokenService.refreshCookieOptions();
  res.clearCookie(env.admin.cookieName, {
    httpOnly: options.httpOnly,
    secure: options.secure,
    sameSite: options.sameSite,
    path: options.path,
  });
}

/** The refresh token, from the cookie first and the body as a fallback. */
function readRefreshToken(req) {
  return req.cookies?.[env.admin.cookieName] || req.body?.refreshToken || null;
}

// --- POST /admin/auth/signup ------------------------------------------------

const signup = asyncHandler(async (req, res) => {
  const { name, username, email, phone, password } = req.body;

  if (!(await isSignupOpen())) {
    throw ApiError.forbidden(
      'Admin sign-up is closed on this server. Ask an existing super admin to invite your address from the Admin Users page, ' +
        'or bootstrap the first account with "npm run seed:admin".',
      'SIGNUP_CLOSED'
    );
  }

  if (!(await isAllowedEmail(email))) {
    throw ApiError.forbidden(
      'That email address has not been approved to create an admin account. Ask an administrator to invite it first.',
      'EMAIL_NOT_ALLOWED'
    );
  }

  // Belt and braces: the zod schema already enforces this, but a controller
  // should not depend on its router being wired with the right validator.
  assertAdminPassword(password);

  const [byEmail, byUsername] = await Promise.all([
    Admin.findOne({ email }),
    Admin.findOne({ username }),
  ]);

  // A verified account already owns this address: tell them to sign in.
  if (byEmail && byEmail.isEmailVerified) {
    throw ApiError.conflict(
      'An admin account already exists for that email address. Please sign in instead.',
      'ADMIN_EXISTS',
      { field: 'email' }
    );
  }

  if (byUsername && (!byEmail || byUsername._id.toString() !== byEmail._id.toString())) {
    throw ApiError.conflict('That username is already taken.', 'USERNAME_TAKEN', {
      field: 'username',
    });
  }

  const passwordHash = await hashPassword(password);
  let admin;

  if (byEmail) {
    // Unverified retry: refresh the details and send a new code.
    byEmail.name = name;
    byEmail.username = username;
    // Only when given: a retry that omits the number must not wipe one the
    // first attempt supplied.
    if (phone) byEmail.phone = phone;
    byEmail.passwordHash = passwordHash;
    byEmail.status = ADMIN_STATUS.PENDING;
    byEmail.failedLoginAttempts = 0;
    byEmail.lockUntil = null;
    await byEmail.save();
    admin = byEmail;
  } else {
    admin = await Admin.create({
      name,
      username,
      email,
      phone: phone || null,
      passwordHash,
      // Role is decided at verification time, never taken from the request.
      role: ADMIN_ROLE.ADMIN,
      status: ADMIN_STATUS.PENDING,
      isEmailVerified: false,
    });
  }

  let otp;
  try {
    otp = await adminOtpService.requestOtp({
      email,
      purpose: ADMIN_OTP_PURPOSE.SIGNUP_VERIFY,
      requestIp: req.ip,
      userAgent: contextOf(req).userAgent,
    });
  } catch (err) {
    // The row is harmless without verification, so leave it: deleting it would
    // break the retry path above and hand an attacker a way to wipe a pending
    // colleague's sign-up by triggering a send failure.
    throw err;
  }

  logger.info(`Admin sign-up started for ${email} (username ${username})`);

  return created(
    res,
    {
      email,
      username,
      // How many admins exist decides whether approval is needed; tell the UI
      // so it can say "you will be the super admin" on the OTP screen.
      willBeSuperAdmin: (await Admin.countDocuments({ isEmailVerified: true })) === 0,
      otp,
      passwordPolicy: describeRules(),
    },
    'Verification code sent to your email address.'
  );
});

// --- POST /admin/auth/signup-eligibility ------------------------------------

/**
 * Whether this address may create an account, which is what decides if the
 * login page shows its "Create one" link.
 *
 * Deliberately a POST, not a GET with the address in the query string: an
 * email address in a URL ends up in access logs, browser history and any proxy
 * in between, and this endpoint is reachable without a session.
 *
 * It is an enumeration oracle, and that is a considered trade rather than an
 * oversight. The alternative - showing the sign-up link to everyone - means
 * every uninvited person fills in a four-field form, proves their email with a
 * code, and only then gets told no, which is worse for them and no better for
 * us. What leaks is whether a specific address was invited to an admin panel
 * whose URL the asker already has, and the rate limiter in front of this route
 * is what stops that being swept at scale.
 *
 * It never reveals whether an *account* exists, only whether one *may be
 * created* - an address with a live account comes back `canSignUp: false`,
 * same as an uninvited one.
 */
const signupEligibility = asyncHandler(async (req, res) => {
  const email = String(req.body.email || '').toLowerCase().trim();

  const [allowed, existing] = await Promise.all([
    isAllowedEmail(email),
    Admin.findOne({ email }).select('isEmailVerified'),
  ]);

  const alreadyRegistered = Boolean(existing && existing.isEmailVerified);
  const canSignUp = allowed && !alreadyRegistered;

  return ok(
    res,
    {
      email,
      canSignUp,
      reason: canSignUp
        ? 'approved'
        : alreadyRegistered
          ? 'already_registered'
          : 'not_invited',
      message: canSignUp
        ? 'This address has been approved. You can create your account.'
        : alreadyRegistered
          ? 'An account already exists for this address. Please sign in.'
          : 'This address has not been approved for an admin account. Ask an administrator to invite it.',
    },
    'OK'
  );
});

// --- POST /admin/auth/verify-otp --------------------------------------------

/**
 * Verifies a sign-up code and applies the approval rule.
 *
 * The "first account wins super_admin" test counts only verified accounts, and
 * is re-run inside the same request that flips the flag. Two people verifying
 * at the same instant could in principle both read zero; the unique index on
 * email means they are different accounts, so the worst case is two
 * super_admins on a brand-new install, which is recoverable from the Admin
 * Users page. Guarding it with a transaction would need a replica set, which
 * a single-node development MongoDB does not provide.
 */
const verifyOtp = asyncHandler(async (req, res) => {
  const { email, otp } = req.body;

  const admin = await Admin.findOne({ email });
  if (!admin) {
    throw ApiError.notFound(
      'No sign-up found for that email address. Please create an account first.',
      'ADMIN_NOT_FOUND'
    );
  }

  if (admin.isEmailVerified) {
    throw ApiError.conflict(
      'That email address is already verified. Please sign in.',
      'ALREADY_VERIFIED'
    );
  }

  await adminOtpService.verifyOtp({
    email,
    purpose: ADMIN_OTP_PURPOSE.SIGNUP_VERIFY,
    code: otp,
  });

  const verifiedCount = await Admin.countDocuments({ isEmailVerified: true });
  const isFirst = verifiedCount === 0;

  admin.isEmailVerified = true;
  admin.role = isFirst ? ADMIN_ROLE.SUPER_ADMIN : ADMIN_ROLE.ADMIN;
  admin.status = isFirst ? ADMIN_STATUS.ACTIVE : ADMIN_STATUS.PENDING;
  if (isFirst) {
    admin.approvedAt = new Date();
  }
  await admin.save();

  // The code did its job; drop every record for this address.
  await adminOtpService.clearForEmail(email, ADMIN_OTP_PURPOSE.SIGNUP_VERIFY);

  /**
   * Close the invitation that let this address in.
   *
   * Done after verification rather than at sign-up, because an unverified
   * sign-up can be retried and consuming the invitation on the first attempt
   * would lock out somebody who mistyped their password and started again.
   *
   * The invited role is applied here too, but only to a non-first account: the
   * first verified admin is a super admin by the rule above whatever any
   * invitation said, since there has to be someone who can approve the rest.
   */
  const invite = await AdminInvite.findUsable(email);
  if (invite) {
    if (!isFirst && invite.role === ADMIN_ROLE.SUPER_ADMIN) {
      admin.role = ADMIN_ROLE.SUPER_ADMIN;
      await admin.save();
    }
    invite.status = 'registered';
    invite.registeredAt = new Date();
    invite.registeredAdminId = admin._id;
    await invite.save();
  }

  void activityLog.recordAudit({
    action: AUDIT_ACTION.ADMIN_SIGNUP,
    admin,
    req,
    targetType: 'admin',
    targetId: admin._id,
    targetLabel: admin.username,
    changes: { role: admin.role, status: admin.status, firstAccount: isFirst },
  });

  logger.info(
    `Admin ${admin.username} verified email; role=${admin.role} status=${admin.status}`
  );

  // The first account can go straight in. Everyone else waits for approval, so
  // there is no session to hand back.
  if (isFirst) {
    admin.lastLoginAt = new Date();
    await admin.save();
    const session = await adminTokenService.issueSession(admin);

    return ok(
      res,
      {
        ...sendSession(res, admin, session),
        approvalRequired: false,
      },
      'Email verified. You are the super admin for this panel.'
    );
  }

  return ok(
    res,
    {
      admin: admin.toPublicJSON(),
      approvalRequired: true,
    },
    'Email verified. A super admin must approve your account before you can sign in.'
  );
});

// --- POST /admin/auth/resend-otp --------------------------------------------

const resendOtp = asyncHandler(async (req, res) => {
  const { email } = req.body;

  const admin = await Admin.findOne({ email });

  // Neutral response: this endpoint must not report whether a sign-up exists.
  if (!admin || admin.isEmailVerified) {
    logger.debug(`Admin OTP resend requested for unknown or verified address: ${email}`);
    return ok(
      res,
      {
        expiresInSeconds: env.otp.ttlSeconds,
        resendInSeconds: env.otp.resendCooldownSeconds,
        otpLength: env.otp.length,
      },
      'If a sign-up is waiting for that address, we have sent a new code.'
    );
  }

  const otp = await adminOtpService.requestOtp({
    email,
    purpose: ADMIN_OTP_PURPOSE.SIGNUP_VERIFY,
    requestIp: req.ip,
    userAgent: contextOf(req).userAgent,
  });

  return ok(res, otp, 'A new verification code is on its way.');
});

// --- POST /admin/auth/login -------------------------------------------------

/**
 * Username-or-email login.
 *
 * Every failure that is about credentials answers with exactly the same
 * message and code, so this endpoint cannot be used to discover which
 * usernames or addresses exist. The status messages (pending / blocked /
 * unverified) are only reachable *after* the password has been verified, which
 * is why they can be specific without leaking anything.
 */
const login = asyncHandler(async (req, res) => {
  const { identifier, password } = req.body;

  const admin = await Admin.findOne({
    $or: [{ username: identifier }, { email: identifier }],
  }).select('+passwordHash');

  const invalidCredentials = ApiError.unauthorized('Invalid credentials.', 'INVALID_CREDENTIALS');

  if (!admin) {
    // Still spend time on a bcrypt comparison so a missing account is not
    // detectably faster than a wrong password.
    await verifyPassword(password, '$2a$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalidinv');
    throw invalidCredentials;
  }

  if (admin.isLocked) {
    const minutes = Math.max(1, Math.ceil((admin.lockUntil.getTime() - Date.now()) / 60000));
    throw ApiError.tooManyRequests(
      `Too many failed sign-in attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
      'ACCOUNT_LOCKED',
      { lockUntil: admin.lockUntil, retryAfterMinutes: minutes }
    );
  }

  const matches = await verifyPassword(password, admin.passwordHash);

  if (!matches) {
    admin.failedLoginAttempts = (admin.failedLoginAttempts || 0) + 1;

    if (admin.failedLoginAttempts >= env.admin.maxFailedLogins) {
      admin.lockUntil = new Date(Date.now() + env.admin.lockMinutes * 60 * 1000);
      admin.failedLoginAttempts = 0;
      await admin.save();

      logger.warn(`Admin ${admin.username} locked for ${env.admin.lockMinutes} minutes`);
      throw ApiError.tooManyRequests(
        `Too many failed sign-in attempts. This account is locked for ${env.admin.lockMinutes} minutes.`,
        'ACCOUNT_LOCKED',
        { lockUntil: admin.lockUntil, retryAfterMinutes: env.admin.lockMinutes }
      );
    }

    await admin.save();
    throw invalidCredentials;
  }

  // Password is right. From here the messages can name the real problem.
  if (!admin.isEmailVerified) {
    throw ApiError.forbidden(
      'Your email address is not verified yet. Check your inbox for the code, or request a new one.',
      'ADMIN_EMAIL_UNVERIFIED',
      { email: admin.email }
    );
  }

  if (admin.status === ADMIN_STATUS.BLOCKED) {
    throw ApiError.forbidden(
      'This account has been blocked. Please contact a super admin.',
      'ADMIN_BLOCKED'
    );
  }

  if (admin.status === ADMIN_STATUS.PENDING) {
    throw ApiError.forbidden(
      'Your account is waiting for approval by a super admin.',
      'ADMIN_PENDING'
    );
  }

  admin.failedLoginAttempts = 0;
  admin.lockUntil = null;
  admin.lastLoginAt = new Date();
  await admin.save();

  const session = await adminTokenService.issueSession(admin);

  void activityLog.recordAudit({
    action: AUDIT_ACTION.ADMIN_LOGIN,
    admin,
    req,
    targetType: 'auth',
    targetId: admin._id,
    targetLabel: admin.username,
  });

  logger.info(`Admin login: ${admin.username} (${admin.role})`);

  return ok(res, sendSession(res, admin, session), 'Signed in.');
});

// --- POST /admin/auth/refresh -----------------------------------------------

const refresh = asyncHandler(async (req, res) => {
  const presented = readRefreshToken(req);

  if (!presented) {
    throw ApiError.unauthorized('Refresh token is required.', 'REFRESH_TOKEN_MISSING');
  }

  try {
    const { admin, session } = await adminTokenService.rotateRefreshToken(presented);
    return ok(res, sendSession(res, admin, session), 'Session refreshed.');
  } catch (err) {
    // A dead token should not be left in the browser to be retried forever.
    clearSessionCookie(res);
    throw err;
  }
});

// --- POST /admin/auth/logout ------------------------------------------------

/**
 * Ends the session. Uses the refresh token to find the account rather than
 * requiring a live access token, so signing out still works after the access
 * token has expired.
 */
const logout = asyncHandler(async (req, res) => {
  const presented = readRefreshToken(req);

  if (presented) {
    const { sha256 } = require('../../utils/password');
    const admin = await Admin.findOne({ refreshTokenHash: sha256(presented) });

    if (admin) {
      await adminTokenService.revokeSession(admin._id);
      void activityLog.recordAudit({
        action: AUDIT_ACTION.ADMIN_LOGOUT,
        admin,
        req,
        targetType: 'auth',
        targetId: admin._id,
        targetLabel: admin.username,
      });
    }
  }

  clearSessionCookie(res);
  return ok(res, { signedOut: true }, 'Signed out.');
});

// --- POST /admin/auth/forgot-password ---------------------------------------

/**
 * Starts a password reset. The response is identical whether or not the account
 * exists, so this cannot be used to enumerate admins.
 */
const forgotPassword = asyncHandler(async (req, res) => {
  const { email } = req.body;

  const neutral = {
    expiresInSeconds: env.otp.ttlSeconds,
    resendInSeconds: env.otp.resendCooldownSeconds,
    otpLength: env.otp.length,
  };

  const admin = await Admin.findOne({ email });

  // A blocked admin must not be able to reset their way back in.
  if (!admin || !admin.isEmailVerified || admin.status === ADMIN_STATUS.BLOCKED) {
    logger.debug(`Admin password reset requested for ineligible address: ${email}`);
    return ok(res, neutral, 'If that account exists, we have sent a reset code.');
  }

  const otp = await adminOtpService.requestOtp({
    email,
    purpose: ADMIN_OTP_PURPOSE.PASSWORD_RESET,
    requestIp: req.ip,
    userAgent: contextOf(req).userAgent,
  });

  return ok(
    res,
    { ...neutral, expiresAt: otp.expiresAt, resendAfter: otp.resendAfter, devOtp: otp.devOtp },
    'If that account exists, we have sent a reset code.'
  );
});

// --- POST /admin/auth/verify-reset-otp --------------------------------------

/** Verifies a reset code and returns the one-use token for /reset-password. */
const verifyResetOtp = asyncHandler(async (req, res) => {
  const { email, otp } = req.body;

  const verification = await adminOtpService.verifyOtp({
    email,
    purpose: ADMIN_OTP_PURPOSE.PASSWORD_RESET,
    code: otp,
  });

  return ok(res, { verified: true, ...verification }, 'Code verified. Set your new password.');
});

// --- POST /admin/auth/reset-password ----------------------------------------

const resetPassword = asyncHandler(async (req, res) => {
  const { email, verificationToken, password } = req.body;

  await adminOtpService.consumeVerificationToken({
    email,
    purpose: ADMIN_OTP_PURPOSE.PASSWORD_RESET,
    verificationToken,
  });

  const admin = await Admin.findOne({ email });
  if (!admin) {
    throw ApiError.notFound('No admin account for that email address.', 'ADMIN_NOT_FOUND');
  }
  if (admin.status === ADMIN_STATUS.BLOCKED) {
    throw ApiError.forbidden('This account has been blocked.', 'ADMIN_BLOCKED');
  }

  assertAdminPassword(password);

  admin.passwordHash = await hashPassword(password);
  // Retires every access token issued before now and ends the live session - a
  // reset must lock out whoever prompted it.
  admin.tokenVersion = (admin.tokenVersion || 0) + 1;
  admin.refreshTokenHash = null;
  admin.failedLoginAttempts = 0;
  admin.lockUntil = null;
  await admin.save();

  await adminOtpService.clearForEmail(email, ADMIN_OTP_PURPOSE.PASSWORD_RESET);

  void activityLog.recordAudit({
    action: AUDIT_ACTION.ADMIN_PASSWORD_RESET,
    admin,
    req,
    targetType: 'auth',
    targetId: admin._id,
    targetLabel: admin.username,
  });

  logger.info(`Admin password reset for ${admin.username}`);
  clearSessionCookie(res);

  // Deliberately no session: the operator signs in with the new password, which
  // confirms they can actually use it.
  return ok(res, { reset: true }, 'Your password has been changed. Please sign in.');
});

// --- GET /admin/auth/me -----------------------------------------------------

const me = asyncHandler(async (req, res) => {
  return ok(res, { admin: req.admin.toPublicJSON() }, 'OK');
});

// --- GET /admin/auth/password-policy ----------------------------------------

/** Lets the UI render the checklist from the server's own rules. */
const passwordPolicy = asyncHandler(async (req, res) => {
  return ok(res, describeRules(), 'OK');
});

module.exports = {
  signup,
  signupEligibility,
  verifyOtp,
  resendOtp,
  login,
  refresh,
  logout,
  forgotPassword,
  verifyResetOtp,
  resetPassword,
  me,
  passwordPolicy,
};
