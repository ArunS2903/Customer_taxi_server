'use strict';

const jwt = require('jsonwebtoken');
const ms = require('../utils/ms');
const { env } = require('../config/env');
const Admin = require('../models/Admin');
const ApiError = require('../utils/ApiError');
const { sha256, randomToken } = require('../utils/password');

/**
 * Admin sessions.
 *
 * Three things keep these apart from customer sessions:
 *   - a different signing secret (ADMIN_JWT_*)
 *   - an `aud: "admin"` claim, verified on every admin request
 *   - a different store: the refresh token hash lives on the Admin document
 *     rather than in the RefreshToken collection
 *
 * Any one of them would be enough to stop a customer token working on an admin
 * route; all three are cheap, and the audience claim is what makes the
 * intent explicit to anyone reading a decoded token.
 *
 * Only one refresh token is valid per admin at a time. Refreshing replaces it,
 * so a stolen token stops working as soon as the real operator refreshes, and
 * "sign out" is a single field write.
 */

function signAccessToken(admin) {
  return jwt.sign(
    {
      sub: admin._id.toString(),
      role: admin.role,
      tv: admin.tokenVersion || 0,
      typ: 'access',
    },
    env.admin.jwt.accessSecret,
    {
      expiresIn: env.admin.jwt.accessTtl,
      audience: env.admin.jwt.audience,
      issuer: env.admin.jwt.issuer,
    }
  );
}

function verifyAccessToken(token) {
  try {
    const payload = jwt.verify(token, env.admin.jwt.accessSecret, {
      audience: env.admin.jwt.audience,
      issuer: env.admin.jwt.issuer,
    });
    if (payload.typ !== 'access') {
      throw ApiError.unauthorized('Wrong token type.', 'TOKEN_INVALID');
    }
    return payload;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err.name === 'TokenExpiredError') {
      // The admin SPA's axios interceptor keys its refresh-and-retry on this.
      throw ApiError.unauthorized('Your session has expired.', 'TOKEN_EXPIRED');
    }
    throw ApiError.unauthorized('Invalid access token.', 'TOKEN_INVALID');
  }
}

/**
 * Refresh tokens are opaque random strings, not JWTs. Nothing needs to read a
 * claim out of them, and an opaque token cannot be forged even if a signing
 * key leaks.
 */
async function issueSession(admin) {
  const refreshToken = randomToken(48);
  const refreshExpiresAt = new Date(Date.now() + ms(env.admin.jwt.refreshTtl));

  await Admin.updateOne(
    { _id: admin._id },
    { $set: { refreshTokenHash: sha256(refreshToken) } }
  );

  return {
    accessToken: signAccessToken(admin),
    refreshToken,
    accessTokenExpiresIn: Math.floor(ms(env.admin.jwt.accessTtl) / 1000),
    refreshTokenExpiresAt: refreshExpiresAt,
    tokenType: 'Bearer',
  };
}

/**
 * Exchanges a refresh token for a new pair, rotating it. The presented token is
 * matched by hash against the one slot on the Admin document, so a token that
 * was already rotated away simply does not match.
 */
async function rotateRefreshToken(presentedToken) {
  if (!presentedToken || typeof presentedToken !== 'string') {
    throw ApiError.unauthorized('Refresh token is required.', 'REFRESH_TOKEN_MISSING');
  }

  const admin = await Admin.findOne({ refreshTokenHash: sha256(presentedToken) }).select(
    '+refreshTokenHash'
  );

  if (!admin) {
    throw ApiError.unauthorized(
      'Your session is no longer valid. Please sign in again.',
      'REFRESH_TOKEN_INVALID'
    );
  }

  // Status can change under a live session: a super_admin may have blocked
  // this account since the last refresh.
  if (!admin.canSignIn) {
    await Admin.updateOne({ _id: admin._id }, { $set: { refreshTokenHash: null } });
    throw ApiError.forbidden(
      admin.status === 'blocked'
        ? 'This account has been blocked. Please contact a super admin.'
        : 'This account is not active. Please contact a super admin.',
      'ADMIN_NOT_ACTIVE'
    );
  }

  const session = await issueSession(admin);
  return { admin, session };
}

/** Ends the session by clearing the one refresh slot. */
async function revokeSession(adminId) {
  await Admin.updateOne({ _id: adminId }, { $set: { refreshTokenHash: null } });
}

/**
 * Cookie options for the refresh token.
 *
 * The SPA is served from a different origin than the API in both development
 * (5174 vs 5000) and most deployments, so the cookie has to be
 * SameSite=None;Secure to be sent at all. Browsers treat http://localhost as a
 * secure context, so this works without TLS locally.
 */
function refreshCookieOptions() {
  const crossSite = env.admin.crossSiteCookie;
  return {
    httpOnly: true,
    secure: crossSite || env.isProduction,
    sameSite: crossSite ? 'none' : 'lax',
    maxAge: ms(env.admin.jwt.refreshTtl),
    path: '/',
  };
}

module.exports = {
  signAccessToken,
  verifyAccessToken,
  issueSession,
  rotateRefreshToken,
  revokeSession,
  refreshCookieOptions,
};
