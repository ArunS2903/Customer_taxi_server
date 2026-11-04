'use strict';

const { env } = require('../config/env');
const AdminOtp = require('../models/AdminOtp');
const ApiError = require('../utils/ApiError');
const logger = require('../config/logger');
const { sha256, randomNumericCode, randomToken } = require('../utils/password');
const { maskEmail } = require('../utils/phone');
const emailProvider = require('./email.provider');

/**
 * Admin email OTPs, with the same policy limits as the customer OTP service
 * (services/otp.service.js) read from the same OTP_* environment variables:
 *
 *   - a per-address resend cooldown (OTP_RESEND_COOLDOWN_SECONDS)
 *   - a per-address hourly cap (OTP_MAX_PER_HOUR)
 *   - a per-code attempt cap (OTP_MAX_ATTEMPTS)
 *   - expiry (OTP_TTL_SECONDS), enforced in code and by a TTL index
 *
 * Codes are stored only as SHA-256 digests, the record is consumed on first
 * successful use, and a verified code is exchanged for a one-use
 * `verificationToken` so "verify my code" and "set my new password" can be two
 * requests without leaving the account open in between.
 */

const VERIFICATION_TOKEN_TTL_MS = 10 * 60 * 1000;

function subjectFor(purpose) {
  return purpose === 'password_reset'
    ? 'Reset your admin password'
    : 'Verify your admin email address';
}

function bodyFor(purpose, code) {
  const minutes = Math.round(env.otp.ttlSeconds / 60);
  const intro =
    purpose === 'password_reset'
      ? 'Use this code to reset your admin password.'
      : 'Use this code to finish creating your admin account.';

  return [
    intro,
    '',
    `Code: ${code}`,
    '',
    `It expires in ${minutes} minute${minutes === 1 ? '' : 's'}. Do not share it with anyone.`,
    'If you did not request this, you can ignore this email and should tell a super admin.',
  ].join('\n');
}

/**
 * Creates and emails an OTP.
 *
 * `devOtp` in the return value is populated only when the email provider is
 * mocked AND we are not in production, so the sign-up flow is testable without
 * an SMTP account. config/env.js refuses to boot a production server with
 * EMAIL_PROVIDER=mock, so this can never leak a live code.
 */
async function requestOtp({ email, purpose, requestIp, userAgent }) {
  const now = Date.now();
  const address = String(email).toLowerCase().trim();

  const latest = await AdminOtp.findOne({ email: address, purpose })
    .sort({ createdAt: -1 })
    .lean();

  if (latest && !latest.consumedAt && new Date(latest.resendAfter).getTime() > now) {
    const waitSeconds = Math.ceil((new Date(latest.resendAfter).getTime() - now) / 1000);
    throw ApiError.tooManyRequests(
      `Please wait ${waitSeconds} more second${waitSeconds === 1 ? '' : 's'} before requesting another code.`,
      'OTP_COOLDOWN',
      { retryAfterSeconds: waitSeconds }
    );
  }

  const oneHourAgo = new Date(now - 60 * 60 * 1000);
  const recentCount = await AdminOtp.countDocuments({
    email: address,
    createdAt: { $gte: oneHourAgo },
  });

  if (recentCount >= env.otp.maxPerHour) {
    throw ApiError.tooManyRequests(
      'Too many verification codes requested for this address. Please try again in an hour.',
      'OTP_LIMIT_REACHED'
    );
  }

  const code = randomNumericCode(env.otp.length);
  const expiresAt = new Date(now + env.otp.ttlSeconds * 1000);
  const resendAfter = new Date(now + env.otp.resendCooldownSeconds * 1000);

  // Retire any older live code for the same purpose, so a resend leaves
  // exactly one working code rather than two.
  await AdminOtp.updateMany(
    { email: address, purpose, consumedAt: null },
    { $set: { consumedAt: new Date() } }
  );

  const record = await AdminOtp.create({
    email: address,
    purpose,
    otpHash: sha256(code),
    maxAttempts: env.otp.maxAttempts,
    expiresAt,
    resendAfter,
    requestIp,
    userAgent,
  });

  let mocked = false;
  try {
    const result = await emailProvider.sendEmail({
      to: address,
      subject: subjectFor(purpose),
      text: bodyFor(purpose, code),
    });
    mocked = Boolean(result.mocked);
  } catch (err) {
    // Delivery failed, so the code is unusable. Retire it rather than leaving
    // the operator waiting for an email that will never arrive.
    await AdminOtp.deleteOne({ _id: record._id });
    logger.error(`Admin OTP delivery failed for ${maskEmail(address)}: ${err.message}`);
    throw ApiError.internal(
      'We could not send the verification code right now. Please try again.',
      'OTP_DELIVERY_FAILED'
    );
  }

  return {
    maskedEmail: maskEmail(address),
    expiresAt,
    resendAfter,
    expiresInSeconds: env.otp.ttlSeconds,
    resendInSeconds: env.otp.resendCooldownSeconds,
    otpLength: env.otp.length,
    devOtp: mocked && !env.isProduction ? code : undefined,
  };
}

/** Verifies a code and returns a one-use `verificationToken` on success. */
async function verifyOtp({ email, purpose, code }) {
  const address = String(email).toLowerCase().trim();

  const record = await AdminOtp.findOne({ email: address, purpose, consumedAt: null }).sort({
    createdAt: -1,
  });

  if (!record) {
    throw ApiError.badRequest(
      'No active verification code for this address. Please request a new one.',
      'OTP_NOT_FOUND'
    );
  }

  if (record.isExpired()) {
    throw ApiError.badRequest('That code has expired. Please request a new one.', 'OTP_EXPIRED');
  }

  if (record.attempts >= record.maxAttempts) {
    throw ApiError.tooManyRequests(
      'Too many incorrect attempts. Please request a new code.',
      'OTP_ATTEMPTS_EXCEEDED'
    );
  }

  if (record.otpHash !== sha256(String(code).trim())) {
    record.attempts += 1;
    // Burn the code once the attempt cap is reached, so a blocked code cannot
    // be retried by waiting - a new one must be requested.
    if (record.attempts >= record.maxAttempts) {
      record.consumedAt = new Date();
    }
    await record.save();

    const remaining = Math.max(0, record.maxAttempts - record.attempts);
    throw ApiError.badRequest(
      remaining > 0
        ? `That code is not correct. ${remaining} attempt${remaining === 1 ? '' : 's'} left.`
        : 'That code is not correct, and this code is now blocked. Please request a new one.',
      'OTP_INCORRECT',
      { attemptsRemaining: remaining }
    );
  }

  const verificationToken = randomToken(32);
  record.consumedAt = new Date();
  record.verificationToken = sha256(verificationToken);
  record.verificationTokenExpiresAt = new Date(Date.now() + VERIFICATION_TOKEN_TTL_MS);
  await record.save();

  return {
    verificationToken,
    verificationTokenExpiresAt: record.verificationTokenExpiresAt,
  };
}

/** Redeems a token from `verifyOtp`. Cleared on success so it cannot replay. */
async function consumeVerificationToken({ email, purpose, verificationToken }) {
  if (!verificationToken) {
    throw ApiError.badRequest(
      'Verify your code before completing this step.',
      'VERIFICATION_TOKEN_MISSING'
    );
  }

  const address = String(email).toLowerCase().trim();
  const record = await AdminOtp.findOne({
    email: address,
    purpose,
    verificationToken: sha256(verificationToken),
  }).select('+verificationToken');

  if (!record) {
    throw ApiError.badRequest(
      'That verification is no longer valid. Please request a new code.',
      'VERIFICATION_TOKEN_INVALID'
    );
  }

  if (
    !record.verificationTokenExpiresAt ||
    record.verificationTokenExpiresAt.getTime() <= Date.now()
  ) {
    throw ApiError.badRequest(
      'That verification has expired. Please request a new code.',
      'VERIFICATION_TOKEN_EXPIRED'
    );
  }

  record.verificationToken = null;
  record.verificationTokenExpiresAt = null;
  await record.save();

  return true;
}

/** Removes every code for an address once the flow it belonged to is done. */
async function clearForEmail(email, purpose) {
  const filter = { email: String(email).toLowerCase().trim() };
  if (purpose) filter.purpose = purpose;
  await AdminOtp.deleteMany(filter);
}

module.exports = { requestOtp, verifyOtp, consumeVerificationToken, clearForEmail };
