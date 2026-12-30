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

/** The transports a phone OTP may be delivered over, in preference order. */
const OTP_DELIVERY_CHANNELS = ['whatsapp', 'email', 'sms'];

/**
 * Parses OTP_PHONE_DELIVERY into an ordered chain.
 *
 * It takes either a single channel (`whatsapp`) or a comma-separated
 * preference order (`whatsapp,email`). Each entry is tried in turn and the
 * first one a provider accepts wins; the rest are never touched.
 *
 * A fallback earns its place because the two realistic transports fail for
 * unrelated reasons - a WhatsApp template can be rejected, or the number may
 * have no WhatsApp account behind it, while SMTP can be down or the customer
 * may have given no address at all. A customer who cannot receive a code
 * cannot get into their account, so one dead transport should not be the end
 * of it.
 *
 * `auto` is kept as the historical spelling of `email,sms`. Unknown names are
 * dropped here and reported by `configWarnings`, and an empty result falls
 * back to `email` rather than to nothing.
 */
function otpDeliveryChain(value) {
  const configured = String(value || 'email').toLowerCase().trim();
  if (configured === 'auto') return ['email', 'sms'];

  const chain = [];
  for (const name of list(configured)) {
    if (OTP_DELIVERY_CHANNELS.includes(name) && !chain.includes(name)) chain.push(name);
  }
  return chain.length ? chain : ['email'];
}

const env = {
  nodeEnv: process.env.NODE_ENV || 'development',

  /**
   * Branding, in one place so the API, the OTP emails and the SMS messages all
   * say the same name. The app and the admin panel read `appName` from
   * GET /public/app-config rather than hardcoding it.
   */
  brand: {
    appName: process.env.APP_NAME || 'PP Track',
    // The From display name on every outbound email.
    emailSenderName: process.env.EMAIL_SENDER_NAME || 'PP Track',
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

  whatsapp: {
    provider: (
      process.env.WHATSAPP_PROVIDER ||
      ((process.env.WHATSAPP_ACCESS_TOKEN || process.env.WHATSAPP_TOKEN) &&
      process.env.WHATSAPP_PHONE_NUMBER_ID
        ? 'cloud'
        : 'mock')
    ).toLowerCase(),
    accessToken: process.env.WHATSAPP_ACCESS_TOKEN || process.env.WHATSAPP_TOKEN || '',
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || '',
    businessAccountId:
      process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || process.env.WHATSAPP_WABA_ID || '',
    verifyToken: process.env.WHATSAPP_VERIFY_TOKEN || '',
    appSecret: process.env.WHATSAPP_APP_SECRET || '',
    apiVersion: process.env.WHATSAPP_API_VERSION || 'v25.0',
    otpTemplate: process.env.WHATSAPP_OTP_TEMPLATE || 'jaspers_market_order_confirmation_v1',
    otpLanguage: process.env.WHATSAPP_OTP_LANGUAGE || 'en_US',
  },

  email: {
    provider: (process.env.EMAIL_PROVIDER || 'mock').toLowerCase(),
    smtpHost: process.env.SMTP_HOST || '',
    smtpPort: int(process.env.SMTP_PORT, 587),
    smtpUser: process.env.SMTP_USER || '',
    smtpPassword: process.env.SMTP_PASSWORD || '',
    from: process.env.EMAIL_FROM || 'no-reply@example.com',
    /**
     * Where a reply should go. Defaults to the sending account, because mail
     * with no reply path at all reads as bulk to a spam filter even when every
     * other signal is clean.
     */
    replyTo: (process.env.EMAIL_REPLY_TO || '').trim(),

    /**
     * Whether to send the branded HTML part at all.
     *
     * Set this false when sending from a free consumer mailbox. A personal
     * Gmail address does not send gradient-header HTML templates; a marketing
     * agency or a phishing kit does, and that mismatch between a consumer From
     * address and a corporate-looking body is one of the signals that puts an
     * otherwise clean, authenticated message in Spam. Plain text from a
     * personal account looks like what it is.
     *
     * Turn it back on once mail goes out from your own authenticated domain,
     * where the HTML costs nothing and reads better.
     */
    sendHtml: bool(process.env.EMAIL_HTML, true),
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
     * The raw configured string, as written. `whatsapp,email` is the
     * deployment policy here: the customer types their mobile number, the code
     * goes to that number on WhatsApp, and if WhatsApp will not take it the
     * code is emailed to the address on the account instead. That keeps the
     * SMS gateway out of the sign-in path entirely, which is why this exists -
     * an OTP that cannot be delivered is an account that cannot be entered.
     *
     * Single values still work: `sms` is the original behaviour, `email` sends
     * only to the account address, `whatsapp` only to WhatsApp, and `auto` is
     * the old spelling of `email,sms`. See `otpDeliveryChain`.
     */
    phoneDeliveryChannel: (process.env.OTP_PHONE_DELIVERY || 'email').toLowerCase(),

    /**
     * The same setting, parsed into the ordered list the OTP service actually
     * walks. `phoneDeliveryChannel` above is kept as the raw configured string
     * so a warning can quote back exactly what was written.
     */
    phoneDeliveryChain: otpDeliveryChain(process.env.OTP_PHONE_DELIVERY),

    length: int(process.env.OTP_LENGTH, 6),
    ttlSeconds: int(process.env.OTP_TTL_SECONDS, 300),
    maxAttempts: int(process.env.OTP_MAX_ATTEMPTS, 5),
    resendCooldownSeconds: int(process.env.OTP_RESEND_COOLDOWN_SECONDS, 30),
    maxPerHour: int(process.env.OTP_MAX_PER_HOUR, 6),

    /**
     * Whether a generated code may be handed back to the client as `devOtp`.
     *
     * This is the requested development affordance: with delivery mocked there
     * is no inbox and no handset to read the code from, so without it the only
     * way to complete a sign-in is to read the server's log - which a tester
     * on a physical handset cannot do while holding the phone.
     *
     * It is a *request*, not the decision. The decision is `discloseDevCode`
     * below, which also requires a non-production environment and a mocked
     * provider. Kept as a separate flag so a developer can switch the
     * disclosure off and rehearse the real "check your phone" experience
     * against the log without changing anything else.
     */
    exposeDevCode: bool(process.env.DEV_EXPOSE_OTP, true),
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
    // Vehicle uploads always store image bytes in MongoDB.
    provider: 'database',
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
 * The single answer to "may this response carry the code itself?".
 *
 * Derived here rather than decided at each call site, so there is one place to
 * read and no route can get it wrong. Production is excluded first and
 * unconditionally: whatever DEV_EXPOSE_OTP says, a production response never
 * contains a code. `assertRequiredConfig` separately refuses to boot
 * production on a mocked provider, so the two guards do not depend on each
 * other being right.
 *
 * Still gated on the provider being mocked at the point of sending (see
 * otp.service.js): a code that really went out by SMS must not also be echoed
 * back over HTTP.
 */
env.otp.discloseDevCode = !env.isProduction && env.otp.exposeDevCode;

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
    if (env.sms.provider === 'mock' && env.otp.phoneDeliveryChain.includes('sms')) {
      throw new Error('SMS_PROVIDER=mock is not allowed in production - OTPs would never be delivered.');
    }
    if (env.otp.phoneDeliveryChain.includes('whatsapp') && env.whatsapp.provider === 'mock') {
      throw new Error('WHATSAPP_PROVIDER=mock is not allowed in production when OTP_PHONE_DELIVERY includes whatsapp.');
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
  }
}

/** Human readable report of optional integrations that are running on mocks. */
function configWarnings() {
  const warnings = [];
  const chain = env.otp.phoneDeliveryChain;
  // Reads as "WhatsApp, then email" - the order codes are actually tried in.
  const chainLabel = chain
    .map((name) => (name === 'sms' ? 'SMS' : name === 'whatsapp' ? 'WhatsApp' : name))
    .join(', then ');

  const mockedOtpChannels = [
    // Unconditional: admin sign-up codes go by email whatever the phone policy.
    env.email.provider === 'mock' ? 'email' : null,
    chain.includes('sms') && env.sms.provider === 'mock' ? 'SMS' : null,
    chain.includes('whatsapp') && env.whatsapp.provider === 'mock' ? 'WhatsApp' : null,
  ]
    .filter(Boolean)
    .join(' and ');

  /**
   * Said first, and in these words, because it is the one line that explains
   * every "why did no SMS arrive" question this configuration produces. The
   * answer is that nothing was sent and the code is in the response.
   */
  if (env.otp.discloseDevCode && mockedOtpChannels) {
    warnings.push(
      `DEVELOPMENT OTP MODE - ${mockedOtpChannels} delivery is mocked, so those codes are not sent. ` +
        'Each code is logged above and returned to the client as "devOtp", which the app shows in its ' +
        'Developer Mode banner. Expiry, the resend cooldown and the attempt cap are all still enforced, ' +
        'and verification still happens on this server. Set DEV_EXPOSE_OTP=false to stop returning the code.'
    );
  }

  if (env.sms.provider === 'mock') {
    // Worded against OTP_PHONE_DELIVERY, because under the `email` policy no
    // sign-in code goes near this provider and saying otherwise sends anyone
    // debugging a missing code to the console instead of the inbox it is in.
    const warning = chain.includes('sms')
      ? 'SMS_PROVIDER=mock - OTP codes are logged to the console, not texted.'
      : `SMS_PROVIDER=mock - booking and status texts are logged to the console, not sent. ` +
        `Sign-in codes are unaffected: OTP_PHONE_DELIVERY routes them to ${chainLabel}.`;
    warnings.push(warning);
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
  // Names every token that was written but is not a transport, rather than
  // only reporting that the whole setting was unusable.
  const unknownChannels = list(String(env.otp.phoneDeliveryChannel)).filter(
    (name) => name !== 'auto' && !OTP_DELIVERY_CHANNELS.includes(name)
  );
  if (unknownChannels.length) {
    warnings.push(
      `OTP_PHONE_DELIVERY="${env.otp.phoneDeliveryChannel}" names ${unknownChannels.join(', ')}, ` +
        `which ${unknownChannels.length === 1 ? 'is not a' : 'are not'} delivery channel` +
        `${unknownChannels.length === 1 ? '' : 's'} - use whatsapp, email, sms or a comma-separated ` +
        `order such as "whatsapp,email". Codes will go to ${chainLabel}.`
    );
  }

  if (chain.includes('whatsapp') && env.whatsapp.provider === 'mock') {
    warnings.push('WHATSAPP_PROVIDER=mock - WhatsApp OTPs are logged to the console, not sent.');
  }
  if (
    chain.includes('whatsapp') &&
    env.whatsapp.provider === 'cloud' &&
    !(env.whatsapp.accessToken && env.whatsapp.phoneNumberId)
  ) {
    warnings.push(
      'OTP_PHONE_DELIVERY includes whatsapp, which requires WHATSAPP_ACCESS_TOKEN (or WHATSAPP_TOKEN) and WHATSAPP_PHONE_NUMBER_ID - WhatsApp OTP delivery will fail.'
    );
  }
  if (!env.whatsapp.verifyToken || !env.whatsapp.appSecret) {
    warnings.push(
      'WHATSAPP_VERIFY_TOKEN / WHATSAPP_APP_SECRET are not both set - WhatsApp webhook verification or POST signature validation will reject requests.'
    );
  }
  if (chain.includes('email') && env.email.provider === 'mock') {
    warnings.push(
      'OTP_PHONE_DELIVERY routes sign-in codes to email, but EMAIL_PROVIDER=mock - codes are only logged. Set EMAIL_PROVIDER=smtp.'
    );
  }
  /**
   * Said at boot because a chain with one live transport has no fallback left:
   * whatever it is, if its credentials are missing there is no way into any
   * account. The providers do check their own credentials, but not until
   * something tries to send - which is one failed sign-in too late.
   */
  if (
    chain.length === 1 &&
    chain[0] === 'email' &&
    env.email.provider === 'smtp' &&
    !(env.email.smtpHost && env.email.smtpUser && env.email.smtpPassword)
  ) {
    warnings.push(
      'OTP_PHONE_DELIVERY=email makes SMTP the only sign-in path, but SMTP_HOST / SMTP_USER / SMTP_PASSWORD are not all set - every login will fail. SMTP_PASSWORD must be a Google App Password.'
    );
  }
  return warnings;
}

module.exports = { env, assertRequiredConfig, configWarnings };
