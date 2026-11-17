'use strict';

require('dotenv').config();

/** Parse a comma separated env var into a trimmed, non-empty array. */
function list(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function int(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function float(value, fallback) {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Parse a truthy/falsy env string. Anything unset falls back. */
function bool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
}

const env = {
  nodeEnv: process.env.NODE_ENV || 'development',

  /**
   * Branding, in one place so the API, the OTP emails and the SMS messages all
   * say the same name. The app and the admin panel read `appName` from
   * GET /public/app-config rather than hardcoding it.
   */
  brand: {
    appName: process.env.APP_NAME || 'PP Travels & Cab',
    // The From display name on every outbound email.
    emailSenderName: process.env.EMAIL_SENDER_NAME || 'PP Travels Service',
    supportUrl: process.env.BRAND_SUPPORT_URL || '',
  },

  port: int(process.env.PORT, 5000),
  apiPrefix: process.env.API_PREFIX || '/api/v1',
  mongoUri: process.env.MONGODB_URI || '',
  corsOrigins: list(process.env.CORS_ORIGINS),

  jwt: {
    accessSecret: process.env.JWT_ACCESS_SECRET || '',
    refreshSecret: process.env.JWT_REFRESH_SECRET || '',
    accessTtl: process.env.JWT_ACCESS_TTL || '15m',
    refreshTtl: process.env.JWT_REFRESH_TTL || '30d',
  },

  sms: {
    provider: (process.env.SMS_PROVIDER || 'mock').toLowerCase(),
    twilioAccountSid: process.env.TWILIO_ACCOUNT_SID || '',
    twilioAuthToken: process.env.TWILIO_AUTH_TOKEN || '',
    twilioFromNumber: process.env.TWILIO_FROM_NUMBER || '',
  },

  email: {
    provider: (process.env.EMAIL_PROVIDER || 'mock').toLowerCase(),
    smtpHost: process.env.SMTP_HOST || '',
    smtpPort: int(process.env.SMTP_PORT, 587),
    smtpUser: process.env.SMTP_USER || '',
    smtpPassword: process.env.SMTP_PASSWORD || '',
    from: process.env.EMAIL_FROM || 'no-reply@example.com',
  },

  maps: {
    serverKey: process.env.GOOGLE_MAPS_SERVER_KEY || '',
    roadFactor: float(process.env.HAVERSINE_ROAD_FACTOR, 1.35),
    fallbackSpeedKmph: float(process.env.FALLBACK_AVG_SPEED_KMPH, 26),
  },

  firebase: {
    serviceAccountPath: process.env.FIREBASE_SERVICE_ACCOUNT_PATH || '',
  },

  otp: {
    /**
     * Where a code goes when the customer identified themselves by mobile
     * number.
     *
     * `email` is the deployment policy here: the customer types their mobile
     * number, and the code is emailed to the address registered against it.
     * That removes the SMS gateway from the sign-in path entirely, which is
     * why this exists - an OTP that cannot be delivered is an account that
     * cannot be entered. `sms` restores the original behaviour, and `auto`
     * tries email first and falls back to SMS when the account has no address.
     */
    phoneDeliveryChannel: (process.env.OTP_PHONE_DELIVERY || 'email').toLowerCase(),
    length: int(process.env.OTP_LENGTH, 6),
    ttlSeconds: int(process.env.OTP_TTL_SECONDS, 300),
    maxAttempts: int(process.env.OTP_MAX_ATTEMPTS, 5),
    resendCooldownSeconds: int(process.env.OTP_RESEND_COOLDOWN_SECONDS, 30),
    maxPerHour: int(process.env.OTP_MAX_PER_HOUR, 6),
  },

  booking: {
    freeCancelWindowSeconds: int(process.env.BOOKING_FREE_CANCEL_WINDOW_SECONDS, 120),
    lateCancelFee: float(process.env.BOOKING_LATE_CANCEL_FEE, 30),
  },

  razorpay: {
    keyId: (process.env.RAZORPAY_KEY_ID || '').trim(),
    keySecret: (process.env.RAZORPAY_KEY_SECRET || '').trim(),
  },

  /**
   * Direct UPI collection.
   *
   * `payeeVpa` is the operator's own UPI ID. A customer pays the full booking
   * amount into it from any UPI app through the intent built in
   * services/payment.service.js.
   *
   * What this can and cannot do, stated plainly because the distinction
   * decides when `payment.isTruePayment` may be set:
   *
   *   - It CAN collect money, for the exact amount, in one transaction.
   *   - It CANNOT, on its own, tell this server whether that transaction
   *     actually settled. A personal or sole-proprietor VPA has no API to
   *     query; only a payment aggregator (Razorpay here) exposes one.
   *
   * So a direct-UPI payment is settled in one of two ways, and never any
   * other: Razorpay confirms the capture (automatic, `verifiedByGateway`), or
   * an administrator checks the bank credit against the customer's UTR and
   * confirms it. Both routes set `isTruePayment`; a customer's own claim never
   * does. See `verifyRazorpayPayment` and `verify` in payment.service.js.
   */
  upi: {
    payeeVpa: (process.env.UPI_PAYEE_VPA || '').trim(),
    payeeName: (process.env.UPI_PAYEE_NAME || '').trim(),
    // Optional ISO 18245 merchant category code, if the payee is registered.
    merchantCode: (process.env.UPI_MERCHANT_CODE || '').trim(),
    currency: (process.env.UPI_CURRENCY || 'INR').trim().toUpperCase(),
    /**
     * What counts as a plausible UPI transaction reference.
     *
     * NPCI issues a twelve-digit UTR, and that is what the app prompts for -
     * but the string a customer actually reads off their receipt is not
     * reliably that. Several bank apps print their own reference instead, with
     * letters in it, and PSP receipts vary again. Rejecting those would mean a
     * customer who has genuinely paid cannot record it, and the only route
     * left is a phone call.
     *
     * So the default is loose: alphanumeric, long enough not to be a typo.
     * It is a sanity check, not an authentication - nothing is marked paid on
     * the strength of this string, an administrator still matches it against
     * the bank credit. A deployment that knows its customers only ever see
     * 12-digit UTRs can tighten it to `^[0-9]{12}$`.
     */
    referencePattern: process.env.UPI_REFERENCE_PATTERN || '^[A-Za-z0-9]{6,30}$',
  },

  admin: {
    // Only these addresses may complete an admin sign-up. An empty list
    // closes sign-up entirely - see controllers/admin/auth.controller.js.
    allowedEmails: list(process.env.ADMIN_ALLOWED_EMAILS).map((e) => e.toLowerCase()),

    // Separate signing keys, so a customer token can never pass adminAuth.
    jwt: {
      accessSecret: process.env.ADMIN_JWT_ACCESS_SECRET || '',
      refreshSecret: process.env.ADMIN_JWT_REFRESH_SECRET || '',
      // Reuses the customer TTLs unless overridden, as the brief asks.
      accessTtl: process.env.ADMIN_JWT_ACCESS_TTL || process.env.JWT_ACCESS_TTL || '15m',
      refreshTtl: process.env.ADMIN_JWT_REFRESH_TTL || process.env.JWT_REFRESH_TTL || '30d',
      // Audience claim checked on every admin token.
      audience: 'admin',
      issuer: process.env.ADMIN_JWT_ISSUER || 'taxi-admin-api',
    },

    maxFailedLogins: int(process.env.ADMIN_MAX_FAILED_LOGINS, 5),
    lockMinutes: int(process.env.ADMIN_LOCK_MINUTES, 15),

    // The admin SPA origin, used for the refresh cookie and the CORS note.
    webOrigin: process.env.ADMIN_WEB_ORIGIN || 'http://localhost:5174',

    // The refresh cookie must be SameSite=None;Secure to survive the
    // cross-origin XHR from the SPA. Browsers treat http://localhost as a
    // secure context, so this works in development too. Set to false to fall
    // back to SameSite=Lax (same-site deployments only).
    crossSiteCookie: bool(process.env.ADMIN_COOKIE_CROSS_SITE, true),
    cookieName: process.env.ADMIN_REFRESH_COOKIE_NAME || 'admin_refresh_token',

    seed: {
      email: (process.env.SEED_ADMIN_EMAIL || '').toLowerCase().trim(),
      username: (process.env.SEED_ADMIN_USERNAME || '').toLowerCase().trim(),
      password: process.env.SEED_ADMIN_PASSWORD || '',
      name: process.env.SEED_ADMIN_NAME || 'Super Admin',
    },
  },

  storage: {
    // 'local' writes to backend/uploads and serves it over HTTP; 'cloudinary'
    // uploads and stores only the returned secure URL.
    provider: (process.env.STORAGE_PROVIDER || 'local').toLowerCase(),
    maxImagesPerVehicle: int(process.env.VEHICLE_MAX_IMAGES, 5),
    maxImageBytes: int(process.env.VEHICLE_MAX_IMAGE_BYTES, 5 * 1024 * 1024),
    localDir: process.env.STORAGE_LOCAL_DIR || 'uploads',
    // Absolute base used to build URLs for locally stored files.
    publicBaseUrl: process.env.STORAGE_PUBLIC_BASE_URL || '',
    cloudinary: {
      cloudName: process.env.CLOUDINARY_CLOUD_NAME || '',
      apiKey: process.env.CLOUDINARY_API_KEY || '',
      apiSecret: process.env.CLOUDINARY_API_SECRET || '',
      folder: process.env.CLOUDINARY_FOLDER || 'travels/vehicles',
    },
  },
};

env.isProduction = env.nodeEnv === 'production';
env.isDevelopment = !env.isProduction;

/**
 * Fails fast on misconfiguration instead of booting a server that cannot sign
 * or verify tokens. Called from server.js before the HTTP listener opens.
 */
function assertRequiredConfig() {
  const missing = [];
  if (!env.mongoUri) missing.push('MONGODB_URI');
  if (!env.jwt.accessSecret) missing.push('JWT_ACCESS_SECRET');
  if (!env.jwt.refreshSecret) missing.push('JWT_REFRESH_SECRET');
  if (!env.admin.jwt.accessSecret) missing.push('ADMIN_JWT_ACCESS_SECRET');
  if (!env.admin.jwt.refreshSecret) missing.push('ADMIN_JWT_REFRESH_SECRET');

  if (missing.length) {
    throw new Error(
      `Missing required environment variables: ${missing.join(', ')}. ` +
        'Copy backend/.env.example to backend/.env and fill them in.'
    );
  }

  if (env.jwt.accessSecret === env.jwt.refreshSecret) {
    throw new Error('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be different values.');
  }

  /**
   * All four signing keys must differ. Reusing the customer access secret for
   * admin tokens would let a customer token be replayed on an admin route even
   * with the audience check, if that check were ever relaxed.
   */
  const secrets = [
    ['JWT_ACCESS_SECRET', env.jwt.accessSecret],
    ['JWT_REFRESH_SECRET', env.jwt.refreshSecret],
    ['ADMIN_JWT_ACCESS_SECRET', env.admin.jwt.accessSecret],
    ['ADMIN_JWT_REFRESH_SECRET', env.admin.jwt.refreshSecret],
  ];
  const seen = new Map();
  for (const [name, value] of secrets) {
    if (!value) continue;
    if (seen.has(value)) {
      throw new Error(`${name} must not reuse the value of ${seen.get(value)}.`);
    }
    seen.set(value, name);
  }

  if (env.isProduction) {
    if (env.sms.provider === 'mock') {
      throw new Error('SMS_PROVIDER=mock is not allowed in production - OTPs would never be delivered.');
    }
    if (!env.maps.serverKey) {
      throw new Error('GOOGLE_MAPS_SERVER_KEY is required in production - fares must not rely on the straight-line estimator.');
    }
    if (env.email.provider === 'mock') {
      throw new Error(
        'EMAIL_PROVIDER=mock is not allowed in production - admin sign-up OTPs and customer sign-in codes would never be delivered.'
      );
    }
    if (!env.corsOrigins.length) {
      throw new Error('CORS_ORIGINS must list the admin web origin in production - an open CORS policy exposes the admin API to any site.');
    }
    if (env.storage.provider === 'cloudinary' && !env.storage.cloudinary.apiSecret) {
      throw new Error('STORAGE_PROVIDER=cloudinary requires CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET.');
    }
  }
}

/** Human readable report of optional integrations that are running on mocks. */
function configWarnings() {
  const warnings = [];
  if (env.sms.provider === 'mock') {
    warnings.push('SMS_PROVIDER=mock - OTP codes are logged to the console, not texted.');
  }
  if (env.email.provider === 'mock') {
    warnings.push('EMAIL_PROVIDER=mock - verification emails are logged to the console, not sent.');
  }
  if (!env.maps.serverKey) {
    warnings.push('GOOGLE_MAPS_SERVER_KEY is empty - distances use the haversine estimator.');
  }
  if (!env.firebase.serviceAccountPath) {
    warnings.push('FIREBASE_SERVICE_ACCOUNT_PATH is empty - push delivery disabled, in-app history still works.');
  }
  if (!env.admin.allowedEmails.length) {
    warnings.push(
      'ADMIN_ALLOWED_EMAILS is empty - admin sign-up is closed. Add the addresses that may register, or bootstrap with "npm run seed:admin".'
    );
  }
  if (!env.razorpay.keyId || !env.razorpay.keySecret) {
    if (env.upi.payeeVpa) {
      warnings.push(
        `RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are empty - online payments collect to ${env.upi.payeeVpa} by direct UPI intent. ` +
          'Money arrives, but nothing can confirm settlement automatically: every payment waits for an administrator to check the ' +
          'bank credit against the UTR before it counts as paid. Add Razorpay keys for automatic verification.'
      );
    } else {
      warnings.push(
        'RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET and UPI_PAYEE_VPA are all empty - the online payment option is hidden and customers can only choose Cash on Pay.'
      );
    }
  }
  if (!['email', 'sms', 'auto'].includes(env.otp.phoneDeliveryChannel)) {
    warnings.push(
      `OTP_PHONE_DELIVERY="${env.otp.phoneDeliveryChannel}" is not one of email, sms or auto - falling back to email.`
    );
  }
  if (env.otp.phoneDeliveryChannel !== 'sms' && env.email.provider === 'mock') {
    warnings.push(
      'OTP_PHONE_DELIVERY routes sign-in codes to email, but EMAIL_PROVIDER=mock - codes are only logged. Set EMAIL_PROVIDER=smtp.'
    );
  }
  if (env.storage.provider === 'local') {
    warnings.push(
      `STORAGE_PROVIDER=local - vehicle images are written to backend/${env.storage.localDir} and served from this server. Use cloudinary for deployment.`
    );
  }
  return warnings;
}

module.exports = { env, assertRequiredConfig, configWarnings };
