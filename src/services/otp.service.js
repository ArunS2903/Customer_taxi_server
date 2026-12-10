'use strict';

const { env } = require('../config/env');
const Otp = require('../models/Otp');
const ApiError = require('../utils/ApiError');
const logger = require('../config/logger');
const { sha256, randomNumericCode, randomToken } = require('../utils/password');
const { OTP_CHANNEL } = require('../constants/domain');
const smsProvider = require('./sms.provider');
const whatsappProvider = require('./whatsapp.provider');
const emailProvider = require('./email.provider');
const emailTemplate = require('./emailTemplate.service');
const { maskPhone, maskEmail } = require('../utils/phone');

/**
 * OTP issue / verify, with the policy limits that keep it from being an SMS
 * money pit or a brute-force target:
 *
 *   - a per-destination resend cooldown (OTP_RESEND_COOLDOWN_SECONDS)
 *   - a per-destination hourly cap (OTP_MAX_PER_HOUR)
 *   - a per-code attempt cap (OTP_MAX_ATTEMPTS)
 *   - expiry (OTP_TTL_SECONDS), enforced in code and by a TTL index
 *
 * Codes are stored only as SHA-256 digests. A verified code is exchanged for a
 * single-use `verificationToken` that authorises exactly one follow-up action,
 * so "verify OTP" and "set my new password" can be two separate requests
 * without leaving an open window on the account.
 */

const VERIFICATION_TOKEN_TTL_MS = 10 * 60 * 1000;

function minutesToExpiry() {
  return Math.max(1, Math.round(env.otp.ttlSeconds / 60));
}

/** The SMS wording. Kept to one segment where the brand name allows it. */
function messageFor(purpose, code) {
  const minutes = minutesToExpiry();
  switch (purpose) {
    case 'reset_password':
      return `${code} is your ${env.brand.appName} password reset code. It expires in ${minutes} minutes. Do not share it with anyone.`;
    case 'login':
      return `${code} is your ${env.brand.appName} login code. It expires in ${minutes} minutes. Do not share it with anyone.`;
    default:
      return `${code} is your ${env.brand.appName} verification code. It expires in ${minutes} minutes. Do not share it with anyone.`;
  }
}

/**
 * Decides where a code is actually delivered, which is not always the thing the
 * customer typed.
 *
 * A customer signs in with their mobile number, but the code may go to the
 * account email, SMS, or WhatsApp depending on OTP_PHONE_DELIVERY. The OTP row
 * stays keyed on the identifier the customer typed, because that is what they
 * will be verified against; only the transport changes.
 *
 * Throws rather than quietly changing delivery channels when an email policy
 * has no address: sending the code somewhere unexpected is worse than saying so.
 */
function resolveDelivery({ channel, destination, deliveryEmail }) {
  if (channel === OTP_CHANNEL.EMAIL) {
    return { via: OTP_CHANNEL.EMAIL, to: destination };
  }

  const policy = env.otp.phoneDeliveryChannel;
  if (policy === 'sms') return { via: OTP_CHANNEL.SMS, to: destination };
  if (policy === 'whatsapp') return { via: 'whatsapp', to: destination };

  const address = String(deliveryEmail || '').trim().toLowerCase();
  if (address) return { via: OTP_CHANNEL.EMAIL, to: address };

  if (policy === 'auto') return { via: OTP_CHANNEL.SMS, to: destination };

  throw ApiError.badRequest(
    'There is no email address on this account to send the code to. Add one in your profile, or contact support.',
    'OTP_NO_EMAIL_ON_ACCOUNT',
    { field: 'email' }
  );
}

/**
 * Creates and delivers an OTP.
 *
 * Returns `{ maskedDestination, expiresAt, resendAfter, devOtp }`. `devOtp` is
 * only populated when the provider is mocked AND `env.otp.discloseDevCode` is
 * set (non-production, DEV_EXPOSE_OTP on), so a developer can complete the flow
 * without an SMS gateway; it is never present in a production response.
 *
 * Note what this does NOT change: the code is still random, still stored only
 * as a hash, still expires, still retires its predecessor, and is still
 * verified by `verifyOtp` on this server. Mocking delivery does not make the
 * client the authority on whether a code is right.
 */
async function requestOtp({
  channel,
  destination,
  purpose,
  requestIp,
  userAgent,
  deliveryEmail,
}) {
  const now = Date.now();
  const normalizedDestination = String(destination).toLowerCase();

  // Resolved before any code is minted: a delivery address we cannot work out
  // should fail the request, not leave a live code nobody can receive.
  const delivery = resolveDelivery({ channel, destination: normalizedDestination, deliveryEmail });

  // Resend cooldown: look at the most recent unconsumed code for this target.
  const latest = await Otp.findOne({ destination: normalizedDestination, purpose })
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

  // Hourly cap per destination.
  const oneHourAgo = new Date(now - 60 * 60 * 1000);
  const recentCount = await Otp.countDocuments({
    destination: normalizedDestination,
    createdAt: { $gte: oneHourAgo },
  });

  if (recentCount >= env.otp.maxPerHour) {
    throw ApiError.tooManyRequests(
      'Too many verification codes requested for this number. Please try again in an hour.',
      'OTP_LIMIT_REACHED'
    );
  }

  const code = randomNumericCode(env.otp.length);
  const expiresAt = new Date(now + env.otp.ttlSeconds * 1000);
  const resendAfter = new Date(now + env.otp.resendCooldownSeconds * 1000);

  // Any older live code for the same purpose is retired, so only the newest
  // code works. Without this, a resend would leave two valid codes.
  await Otp.updateMany(
    { destination: normalizedDestination, purpose, consumedAt: null },
    { $set: { consumedAt: new Date() } }
  );

  const record = await Otp.create({
    channel,
    destination: normalizedDestination,
    purpose,
    codeHash: sha256(code),
    expiresAt,
    resendAfter,
    maxAttempts: env.otp.maxAttempts,
    requestIp,
    userAgent,
  });

  let mocked = false;
  try {
    if (delivery.via === OTP_CHANNEL.SMS) {
      const result = await smsProvider.sendSms({
        to: delivery.to,
        message: messageFor(purpose, code),
      });
      mocked = Boolean(result.mocked);
    } else if (delivery.via === 'whatsapp') {
      const result = await whatsappProvider.sendWhatsApp({
        to: delivery.to,
        code,
      });
      mocked = Boolean(result.mocked);
    } else {
      const minutes = minutesToExpiry();
      const { subject, html } = emailTemplate.otpEmail({
        code,
        purpose,
        minutes,
        // Named in the email so a customer signing in by mobile number can see
        // which account the code belongs to, without the full number being in
        // an inbox that may be shared or synced.
        maskedIdentifier: channel === OTP_CHANNEL.SMS ? maskPhone(normalizedDestination) : null,
      });
      const result = await emailProvider.sendEmail({
        to: delivery.to,
        subject,
        text: emailTemplate.otpText({ code, purpose, minutes }),
        html,
      });
      mocked = Boolean(result.mocked);
    }
    if (mocked && env.otp.discloseDevCode) {
      // One line a tester can grep for while watching the server, and the
      // place to look when the app's banner is not showing a code: if this
      // says "returned to client" and the banner is empty, the build is a
      // release build and is dropping it, which is intended behaviour.
      logger.warn(
        `[DEV OTP] ${code} for ${maskPhone(normalizedDestination)} (${purpose}) - ` +
          `not sent anywhere, returned to client, expires in ${minutesToExpiry()} min`
      );
    }
  } catch (err) {
    // Delivery failed, so the code is unusable. Retire it rather than leaving
    // the customer staring at a screen waiting for an SMS that will not arrive.
    await Otp.deleteOne({ _id: record._id });
    logger.error(
      `OTP delivery failed for ${maskPhone(normalizedDestination)} via ${delivery.via}: ${err.message}`
    );
    if (err.twilioCode === 21608) {
      throw ApiError.badGateway(
        'This Twilio trial account can only send SMS to verified recipient numbers. Verify this phone number in Twilio Console or upgrade the account, then try again.',
        'OTP_RECIPIENT_NOT_VERIFIED'
      );
    }
    throw ApiError.internal(
      'We could not send the verification code right now. Please try again.',
      'OTP_DELIVERY_FAILED'
    );
  }

  return {
    maskedDestination:
      channel === OTP_CHANNEL.SMS ? maskPhone(normalizedDestination) : maskEmail(normalizedDestination),
    /**
     * Where the code actually went, which the app shows on the OTP screen.
     * Without it a customer who typed a mobile number is told to check for an
     * SMS that was never sent, and gives up before looking at their inbox.
     */
    deliveryChannel: delivery.via,
    deliveredTo:
      delivery.via === OTP_CHANNEL.EMAIL ? maskEmail(delivery.to) : maskPhone(delivery.to),
    expiresAt,
    resendAfter,
    expiresInSeconds: env.otp.ttlSeconds,
    resendInSeconds: env.otp.resendCooldownSeconds,
    /**
     * The code itself, for development only.
     *
     * Three things must all hold, and they are separate on purpose:
     *   - `mocked` - the provider that just handled this code did not send it
     *     anywhere, so echoing it discloses nothing that was also transmitted
     *   - `env.otp.discloseDevCode` - non-production, and DEV_EXPOSE_OTP on
     *   - a code was actually generated for this request
     *
     * `undefined` rather than null, so JSON.stringify drops the key entirely:
     * a production response has no `devOtp` field at all, not an empty one.
     */
    devOtp: mocked && env.otp.discloseDevCode ? code : undefined,
  };
}

/**
 * Verifies a code and, on success, consumes it and returns a one-use
 * `verificationToken` the caller must present to the follow-up endpoint.
 */
async function verifyOtp({ destination, purpose, code }) {
  const normalizedDestination = String(destination).toLowerCase();

  const record = await Otp.findOne({
    destination: normalizedDestination,
    purpose,
    consumedAt: null,
  }).sort({ createdAt: -1 });

  if (!record) {
    throw ApiError.badRequest(
      'No active verification code for this number. Please request a new one.',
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

  if (record.codeHash !== sha256(String(code).trim())) {
    record.attempts += 1;
    await record.save();
    const remaining = Math.max(0, record.maxAttempts - record.attempts);
    throw ApiError.badRequest(
      remaining > 0
        ? `That code is not correct. ${remaining} attempt${remaining === 1 ? '' : 's'} left.`
        : 'That code is not correct. Please request a new code.',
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

/**
 * Redeems a verificationToken produced by `verifyOtp`. Throws unless the token
 * matches a consumed, unexpired OTP for this destination and purpose. The token
 * is cleared on success so it cannot be replayed.
 */
async function consumeVerificationToken({ destination, purpose, verificationToken }) {
  if (!verificationToken) {
    throw ApiError.badRequest(
      'Verify your code before completing this step.',
      'VERIFICATION_TOKEN_MISSING'
    );
  }

  const normalizedDestination = String(destination).toLowerCase();
  const record = await Otp.findOne({
    destination: normalizedDestination,
    purpose,
    verificationToken: sha256(verificationToken),
  }).select('+verificationToken');

  if (!record) {
    throw ApiError.badRequest(
      'That verification is no longer valid. Please request a new code.',
      'VERIFICATION_TOKEN_INVALID'
    );
  }

  if (!record.verificationTokenExpiresAt || record.verificationTokenExpiresAt.getTime() <= Date.now()) {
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

module.exports = { requestOtp, verifyOtp, consumeVerificationToken, resolveDelivery };
