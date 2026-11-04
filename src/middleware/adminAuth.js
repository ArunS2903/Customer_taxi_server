'use strict';

const Admin = require('../models/Admin');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const adminTokenService = require('../services/adminToken.service');
const { ADMIN_ROLE, ADMIN_STATUS } = require('../constants/admin');

/**
 * Admin route guards.
 *
 * `requireAdmin` is the counterpart of middleware/auth.js `requireAuth`, but
 * it is deliberately a separate function rather than a flag on the same one.
 * A customer token cannot pass it for three independent reasons: it is signed
 * with a different secret, it carries no `aud: "admin"` claim, and its `sub`
 * is an id in the customers collection which is looked up here against
 * `admins`. Each check would be sufficient; having all three means relaxing
 * one by accident does not open the panel.
 */

function extractBearer(req) {
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

/**
 * Requires a valid admin access token and puts the Admin document on
 * `req.admin`.
 *
 * Status is re-read from the database on every request rather than trusted
 * from the token, so blocking an admin takes effect immediately instead of
 * waiting out the access token's 15-minute life.
 */
const requireAdmin = asyncHandler(async (req, res, next) => {
  const token = extractBearer(req);

  if (!token) {
    throw ApiError.unauthorized('Sign in to continue.', 'AUTH_REQUIRED');
  }

  const payload = adminTokenService.verifyAccessToken(token);
  const admin = await Admin.findById(payload.sub);

  if (!admin) {
    throw ApiError.unauthorized('This account no longer exists.', 'ADMIN_NOT_FOUND');
  }

  // A password reset bumps tokenVersion, which retires tokens issued before it.
  if ((admin.tokenVersion || 0) !== (payload.tv || 0)) {
    throw ApiError.unauthorized(
      'Your session is no longer valid. Please sign in again.',
      'TOKEN_REVOKED'
    );
  }

  if (admin.status === ADMIN_STATUS.BLOCKED) {
    throw ApiError.forbidden(
      'This account has been blocked. Please contact a super admin.',
      'ADMIN_BLOCKED'
    );
  }

  if (admin.status !== ADMIN_STATUS.ACTIVE) {
    throw ApiError.forbidden(
      'This account is waiting for approval by a super admin.',
      'ADMIN_PENDING'
    );
  }

  if (!admin.isEmailVerified) {
    throw ApiError.forbidden('Verify your email address to continue.', 'ADMIN_EMAIL_UNVERIFIED');
  }

  req.admin = admin;
  req.adminAccessToken = token;
  next();
});

/**
 * Restricts a route to the listed roles. Always used after `requireAdmin`:
 *
 *   adminRouter.use(requireAdmin);
 *   adminRouter.use('/admins', requireRole(ADMIN_ROLE.SUPER_ADMIN), adminUserRoutes);
 */
function requireRole(...roles) {
  const allowed = roles.flat();

  return function roleGuard(req, res, next) {
    if (!req.admin) {
      return next(ApiError.unauthorized('Sign in to continue.', 'AUTH_REQUIRED'));
    }

    if (!allowed.includes(req.admin.role)) {
      return next(
        ApiError.forbidden(
          'Only a super admin can do that.',
          'INSUFFICIENT_ROLE',
          { requiredRole: allowed }
        )
      );
    }

    return next();
  };
}

/** Shorthand for the Admin Users pages. */
const requireSuperAdmin = requireRole(ADMIN_ROLE.SUPER_ADMIN);

module.exports = { requireAdmin, requireRole, requireSuperAdmin, extractBearer };
