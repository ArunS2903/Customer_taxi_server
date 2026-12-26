'use strict';

const fs = require('fs');
const path = require('path');
const { formatPhoneForDisplay } = require('../utils/phone');

/**
 * Brand name rendered across all outbound email templates.
 * Always kept as "PP Track" so emails stay on-brand even if an environment
 * variable still holds an older company name.
 */
const EMAIL_BRAND_NAME = 'PP Track';
const LOGO_CID = 'pp-track-logo';
const LOGO_PATH = path.join(__dirname, '..', 'assets', 'pp-track-logo.png');

let cachedLogoBuffer = null;

function logoAttachment() {
  try {
    if (!cachedLogoBuffer) cachedLogoBuffer = fs.readFileSync(LOGO_PATH);
    return {
      filename: 'pp-track-logo.png',
      contentType: 'image/png',
      contentId: LOGO_CID,
      content: cachedLogoBuffer,
    };
  } catch {
    return null;
  }
}

/**
 * The HTML wrapper every outbound email shares.
 *
 * Written as inline-styled tables rather than a stylesheet because that is the
 * only thing Gmail, Outlook and the iOS client all render the same way: Gmail
 * strips <style> blocks in the web client, and Outlook's Word engine ignores
 * most of what survives. The same constraint rules out flexbox, CSS gradients
 * on text, and web fonts.
 *
 * The brand gradient is sampled from the PP Track logo - flame orange through
 * fiery red into dark charcoal - applied with `background-image` and backed by
 * a solid `background-color` so clients that drop the gradient still show the
 * right brand colour behind white text.
 */

const BRAND = {
  gold: '#f59e0b',
  orange: '#f06000',
  red: '#d91400',
  crimson: '#a80d00',
  charcoal: '#181818',
  black: '#0f1012',
  // The solid fallback. Rich logo red, dark enough to carry white text.
  solid: '#c91c00',
  ink: '#111315',
  body: '#33373d',
  muted: '#646973',
  border: '#e5e7eb',
  surface: '#ffffff',
  page: '#f4f4f5',
  calloutBg: '#fff6f0',
  calloutBorder: '#f5c6b0',
};

const GRADIENT = `linear-gradient(135deg, ${BRAND.orange} 0%, ${BRAND.red} 38%, ${BRAND.crimson} 68%, ${BRAND.charcoal} 100%)`;
const PILL_GRADIENT = `linear-gradient(90deg, #ff8c00 0%, #f05000 36%, #b81800 72%, #180602 100%)`;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Wraps body HTML in the branded shell.
 *
 * `preheader` is the grey line an inbox shows beside the subject. It is hidden
 * in the message itself by a zero-height span - without one, clients lift the
 * first words of the body instead, which for an OTP mail means the inbox list
 * displays the code.
 */
function shell({ title, preheader, bodyHtml, showLogo = false }) {
  const appName = escapeHtml(EMAIL_BRAND_NAME);
  const hasLogo = showLogo && Boolean(logoAttachment());
  const headerContent = hasLogo
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
              <tr>
                <td width="178" valign="middle" style="padding-right:16px;">
                  <img src="cid:${LOGO_CID}" alt="${appName}" width="166" style="display:block;border:0;outline:none;text-decoration:none;max-width:166px;height:auto;">
                </td>
                <td width="1" valign="middle" style="background-color:rgba(255,255,255,0.45);font-size:0;line-height:0;">&nbsp;</td>
                <td valign="middle" style="padding-left:16px;">
                  <div style="font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:21px;line-height:1.15;font-weight:700;color:#ffffff;letter-spacing:0.4px;">${appName}</div>
                  <div style="font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:13px;line-height:1.35;font-style:italic;color:#ffffff;opacity:0.92;padding-top:3px;">Every journey, made easy.</div>
                </td>
              </tr>
            </table>`
    : `<div style="font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:20px;line-height:1.2;font-weight:700;color:#ffffff;letter-spacing:0.5px;">${appName}</div>
            <div style="font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:12.5px;line-height:1.4;font-style:italic;color:#ffffff;opacity:0.9;padding-top:4px;">Every journey, made easy.</div>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background-color:${BRAND.page};">
<span style="display:none !important;visibility:hidden;opacity:0;height:0;width:0;overflow:hidden;mso-hide:all;">${escapeHtml(preheader || '')}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${BRAND.page};padding:24px 12px;">
  <tr>
    <td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:580px;background-color:${BRAND.surface};border-radius:16px;overflow:hidden;border:1px solid ${BRAND.border};">
        <tr>
          <td style="background-color:${BRAND.solid};background-image:${GRADIENT};border-bottom:3px solid ${BRAND.orange};padding:20px 24px;">
            ${headerContent}
          </td>
        </tr>
        <tr>
          <td style="padding:30px 32px 32px 32px;font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:${BRAND.body};font-size:15px;line-height:1.6;">
${bodyHtml}
          </td>
        </tr>
        <tr>
          <td style="padding:18px 32px 24px 32px;border-top:1px solid ${BRAND.border};font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:12px;line-height:1.5;color:${BRAND.muted};">
            This is an automated message from ${appName}. Please do not reply to it.
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}

/**
 * The one-time code email.
 *
 * The code is rendered as large, letter-spaced text rather than an image, so
 * it is selectable and copyable - a code a customer cannot copy is a code they
 * will mistype.
 */
function otpEmail({ code, purpose, minutes, maskedIdentifier }) {
  const titles = {
    login: 'Your sign-in code',
    register: 'Confirm your mobile number',
    reset_password: 'Your password reset code',
    verify_email: 'Verify your email address',
    verify_phone: 'Confirm your mobile number',
    signup_verify: 'Verify your admin account',
    password_reset: 'Your password reset code',
  };

  const leads = {
    login: maskedIdentifier
      ? `Use this code to sign in to ${escapeHtml(EMAIL_BRAND_NAME)} with mobile number ${escapeHtml(maskedIdentifier)}.`
      : `Use this code to sign in to ${escapeHtml(EMAIL_BRAND_NAME)}.`,
    register: 'Use this code to finish creating your account.',
    reset_password: 'Use this code to set a new password.',
    verify_email: 'Use this code to confirm this email address.',
    verify_phone: 'Use this code to confirm your mobile number.',
    signup_verify: 'Use this code to finish creating your admin account.',
    password_reset: 'Use this code to set a new password.',
  };

  const title = titles[purpose] || 'Your verification code';
  const lead = leads[purpose] || 'Use this code to continue.';

  const bodyHtml = `
            <div style="font-size:20px;font-weight:700;color:${BRAND.ink};padding-bottom:10px;">${escapeHtml(title)}</div>
            <div style="padding-bottom:22px;">${lead}</div>
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
              <tr>
                <td align="center" style="background-color:${BRAND.calloutBg};border:1px solid ${BRAND.calloutBorder};border-radius:12px;padding:20px 12px;">
                  <div style="font-family:Consolas,Menlo,Courier New,monospace;font-size:34px;line-height:1.1;font-weight:700;letter-spacing:9px;color:${BRAND.solid};">${escapeHtml(code)}</div>
                </td>
              </tr>
            </table>
            <div style="padding-top:18px;">This code expires in <strong>${minutes} minute${minutes === 1 ? '' : 's'}</strong> and can be used once.</div>
            <div style="padding-top:14px;color:${BRAND.muted};font-size:13px;">
              ${escapeHtml(EMAIL_BRAND_NAME)} will never ask you for this code by phone, SMS or email.
              If you did not request it, you can ignore this message and nothing will change.
            </div>`;

  return {
    /**
     * Brand first, code second.
     *
     * A subject that opens with a bare six-digit number is one of the oldest
     * phishing shapes there is, and Gmail scores it accordingly - which is how
     * a code nobody can read ends up in Spam. Leading with the sender's own
     * name says who it is from before it says anything else, and the code is
     * still early enough to be readable in a phone's notification preview,
     * which is the whole point of putting it in the subject at all.
     */
    subject: `${EMAIL_BRAND_NAME}: ${code} is your ${codeNoun(purpose)}`,
    html: shell({ title, preheader: `${title} - expires in ${minutes} minutes.`, bodyHtml }),
  };
}

/** The plain-text fallback, and what the mock provider logs. */
/** "sign-in code" / "password reset code" / "verification code". */
function codeNoun(purpose) {
  if (purpose === 'reset_password' || purpose === 'password_reset') return 'password reset code';
  if (purpose === 'login') return 'sign-in code';
  return 'verification code';
}

function otpText({ code, purpose, minutes }) {
  const what = codeNoun(purpose);

  return (
    `${code} is your ${EMAIL_BRAND_NAME} ${what}. ` +
    `It expires in ${minutes} minute${minutes === 1 ? '' : 's'} and can be used once. ` +
    'Do not share it with anyone.'
  );
}

/** A generic notice email, used for admin invitations and account events. */
function noticeEmail({ title, preheader, paragraphs = [], callout, actionLabel, actionUrl }) {
  const body = [
    `<div style="font-size:20px;font-weight:700;color:${BRAND.ink};padding-bottom:12px;">${escapeHtml(title)}</div>`,
    ...paragraphs.map((p) => `<div style="padding-bottom:14px;">${escapeHtml(p)}</div>`),
    callout
      ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr>` +
        `<td style="background-color:${BRAND.calloutBg};border:1px solid ${BRAND.calloutBorder};border-radius:12px;padding:16px 18px;color:${BRAND.ink};font-size:14px;">${escapeHtml(callout)}</td>` +
        `</tr></table>`
      : '',
    actionLabel && actionUrl
      ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="padding-top:22px;"><tr>` +
        `<td style="background-color:${BRAND.solid};background-image:${GRADIENT};border-radius:10px;">` +
        `<a href="${escapeHtml(actionUrl)}" style="display:inline-block;padding:13px 26px;font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;">${escapeHtml(actionLabel)}</a>` +
        `</td></tr></table>`
      : '',
  ].join('\n');

  return shell({ title, preheader: preheader || title, bodyHtml: body });
}

function formatBookingDateTime(value) {
  if (!value) return 'N/A';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'N/A';
  return date.toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}

function formatBookingDate(value) {
  if (!value) return 'N/A';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'N/A';
  return date.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

/**
 * Short confirmation email sent to PP Track admin users whenever a customer
 * confirms a booking through the Customer Web.
 */
function bookingConfirmedAdminEmail(booking) {
  const appName = EMAIL_BRAND_NAME;
  const bookingId = booking?.bookingCode || 'N/A';
  const customerName = booking?.customerName || 'N/A';
  const phoneNumber = booking?.customerPhone
    ? formatPhoneForDisplay(booking.customerPhone)
    : 'N/A';
  const pickupLocation = booking?.pickup?.address || 'N/A';
  const dropLocation = booking?.destination?.address || 'N/A';
  const pickupDateTime = formatBookingDateTime(
    booking?.hire?.startAt || booking?.scheduledAt || booking?.createdAt
  );
  const returnDate = formatBookingDate(booking?.hire?.endAt);
  const vehicleType = booking?.vehicleTypeName || booking?.vehicle?.name || 'N/A';

  const details = [
    ['Booking ID', bookingId],
    ['Customer Name', customerName],
    ['Phone Number', phoneNumber],
    ['Pickup Location', pickupLocation],
    ['Drop Location', dropLocation],
    ['Pickup Date & Time', pickupDateTime],
    ['Return Date', returnDate],
    ['Vehicle Type', vehicleType],
  ];

  const text = [
    'Hello Admin,',
    '',
    `A new customer booking has been successfully confirmed through the ${appName} Customer Website.`,
    '',
    'Booking Details',
    ...details.map(([label, value]) => `- ${label}: ${value}`),
    '',
    'Status: Confirmed',
    '',
    'Please review the booking and proceed with the necessary arrangements.',
    '',
    'Regards,',
    `${appName} – Booking Management System`,
    'Every journey, made easy.',
  ].join('\n');

  const rowsHtml = details
    .map(
      ([label, value]) =>
        `<li style="margin:0 0 6px 0;"><strong style="color:${BRAND.ink};">${escapeHtml(label)}:</strong> ${escapeHtml(value)}</li>`
    )
    .join('\n              ');

  const title = `New Booking Confirmed - ${bookingId}`;
  const bodyHtml = `
            <div style="padding-bottom:14px;">Hello Admin,</div>
            <div style="padding-bottom:16px;">A new customer booking has been successfully confirmed through the ${escapeHtml(appName)} Customer Website.</div>
            <div style="font-size:15px;font-weight:700;color:${BRAND.ink};padding-bottom:8px;">Booking Details</div>
            <ul style="margin:0 0 16px 0;padding-left:20px;color:${BRAND.body};font-size:14px;line-height:1.5;">
              ${rowsHtml}
            </ul>
            <div style="padding-bottom:14px;"><strong style="color:${BRAND.ink};">Status:</strong> Confirmed</div>
            <div style="padding-bottom:18px;">Please review the booking and proceed with the necessary arrangements.</div>
            <div style="color:${BRAND.body};font-size:14px;line-height:1.6;">
              Regards,<br>
              <strong style="color:${BRAND.ink};">${escapeHtml(appName)} &ndash; Booking Management System</strong><br>
              <span style="color:${BRAND.muted};">Every journey, made easy.</span>
            </div>`;

  const inlineLogo = logoAttachment();

  return {
    subject: `${appName}: ${title}`,
    text,
    attachments: inlineLogo ? [inlineLogo] : [],
    html: shell({
      title,
      preheader: `Booking ${bookingId} confirmed by ${customerName}.`,
      bodyHtml,
      showLogo: Boolean(inlineLogo),
    }),
  };
}

function formatMapPoint(place) {
  if (!place) return '';
  const lat = Number(place.latitude);
  const lng = Number(place.longitude);
  if (Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0)) {
    return `${lat},${lng}`;
  }
  return String(place.address || '').trim();
}

/**
 * Builds a Google Maps driving directions URL from pickup ("From") to drop ("To").
 * Uses coordinates when available for pin-accurate routing, falling back to addresses.
 */
function buildDirectionsUrl(pickup, destination) {
  const origin = formatMapPoint(pickup);
  const dest = formatMapPoint(destination);
  if (!origin || !dest) return null;

  const params = new URLSearchParams({
    api: '1',
    origin,
    destination: dest,
    travelmode: 'driving',
  });
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

/**
 * Builds a Google Maps pin URL for a single location (From or To).
 */
function buildLocationUrl(place) {
  const query = formatMapPoint(place);
  if (!query) return null;

  const params = new URLSearchParams({
    api: '1',
    query,
  });
  return `https://www.google.com/maps/search/?${params.toString()}`;
}

/**
 * Email sent to the allocated driver with trip details, individual From/To
 * location buttons, and a Google Maps driving directions link.
 */
function driverAllocatedEmail({ booking, driver }) {
  const appName = EMAIL_BRAND_NAME;
  const driverName = driver?.fullName || booking?.driver?.name || 'Driver';
  const bookingId = booking?.bookingCode || 'N/A';
  const customerName = booking?.customerName || 'N/A';
  const rawPhone = String(booking?.customerPhone || '').trim();
  const customerPhone = rawPhone ? formatPhoneForDisplay(rawPhone) : 'N/A';
  const telHref = rawPhone ? `tel:${rawPhone.replace(/\s+/g, '')}` : null;
  const fromLocation = booking?.pickup?.address || 'N/A';
  const toLocation = booking?.destination?.address || 'N/A';
  const pickupDateTime = formatBookingDateTime(
    booking?.hire?.startAt || booking?.scheduledAt || booking?.createdAt
  );
  const returnDate = formatBookingDate(booking?.hire?.endAt);
  const vehicleName =
    booking?.vehicle?.name || booking?.driver?.vehicleModel || booking?.vehicleTypeName || 'N/A';
  const plate = booking?.vehicle?.registrationNumber || booking?.driver?.vehicleNumber || '';
  const vehicle = plate ? `${vehicleName} (${plate})` : vehicleName;
  const fromLocationUrl = buildLocationUrl(booking?.pickup);
  const toLocationUrl = buildLocationUrl(booking?.destination);
  const directionsUrl = buildDirectionsUrl(booking?.pickup, booking?.destination);
  const notes = [booking?.driver?.note, booking?.specialInstructions].filter(Boolean).join(' | ');

  const details = [
    ['🎫', 'Booking ID', bookingId, null],
    ['👤', 'Customer Name', customerName, null],
    ['📞', 'Customer Phone', customerPhone, telHref],
    ['📍', 'From Location', fromLocation, null],
    ['🏁', 'To Location', toLocation, null],
    ['📅', 'Pickup Date & Time', pickupDateTime, null],
    ['📅', 'Return Date', returnDate, null],
    ['🚗', 'Vehicle', vehicle, null],
    ...(notes ? [['📝', 'Instructions', notes, null]] : []),
  ];

  const text = [
    `Hello ${driverName},`,
    '',
    `You have been allocated to a new trip through ${appName}.`,
    '',
    'Trip Details',
    ...details.map(([, label, value]) => `- ${label}: ${value}`),
    ...(fromLocationUrl ? ['', `From Location: ${fromLocationUrl}`] : []),
    ...(toLocationUrl ? [`To Location: ${toLocationUrl}`] : []),
    ...(directionsUrl ? [`Directions (From -> To): ${directionsUrl}`] : []),
    '',
    'Please reach the pickup location on time and have a safe journey.',
    '',
    'Regards,',
    `${appName} – Booking Management System`,
    'Every journey, made easy.',
  ].join('\n');

  const pillButton = (href, label, minWidth = 170) =>
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="display:inline-table;vertical-align:middle;">
              <tr>
                <td align="center" style="background-color:${BRAND.solid};background-image:${PILL_GRADIENT};border-radius:999px;min-width:${minWidth}px;">
                  <a href="${escapeHtml(href)}" style="display:inline-block;padding:11px 22px;font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:13.5px;font-weight:700;color:#ffffff;text-decoration:none;white-space:nowrap;">${label}</a>
                </td>
              </tr>
            </table>`;

  const locationButtonsHtml =
    fromLocationUrl || toLocationUrl
      ? `
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 20px 0;">
              <tr>
                ${
                  fromLocationUrl
                    ? `<td style="padding:0 12px 8px 0;">${pillButton(fromLocationUrl, '&#128205; From Location', 165)}</td>`
                    : ''
                }
                ${
                  toLocationUrl
                    ? `<td style="padding:0 0 8px 0;">${pillButton(toLocationUrl, '&#128205; To Location', 165)}</td>`
                    : ''
                }
              </tr>
            </table>`
      : '';

  const rowsHtml = details
    .map(([icon, label, value, href]) => {
      const valueHtml = href
        ? `<a href="${escapeHtml(href)}" style="color:#1a73e8;text-decoration:underline;font-weight:500;">${escapeHtml(value)}</a>`
        : `<span style="color:${BRAND.ink};">${escapeHtml(value)}</span>`;
      return `<tr>
                <td width="26" valign="top" style="padding:4px 6px 4px 0;font-size:14px;line-height:1.45;">${icon}</td>
                <td valign="top" style="padding:4px 0;font-size:14px;line-height:1.45;color:${BRAND.body};"><strong style="color:${BRAND.ink};">${escapeHtml(label)}:</strong> ${valueHtml}</td>
              </tr>`;
    })
    .join('\n              ');

  const directionsHtml = directionsUrl
    ? `
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:18px 0 12px 0;">
              <tr>
                <td>${pillButton(directionsUrl, 'Open Directions (From &rarr; To)', 235)}</td>
              </tr>
            </table>
            <div style="padding-bottom:16px;font-size:12.5px;line-height:1.5;color:${BRAND.muted};word-break:break-all;">
              Google Maps link: <a href="${escapeHtml(directionsUrl)}" style="color:${BRAND.red};text-decoration:underline;">${escapeHtml(directionsUrl)}</a>
            </div>`
    : '';

  const title = `New Trip Assigned - ${bookingId}`;
  const bodyHtml = `
            <div style="font-size:16px;font-weight:700;color:${BRAND.ink};padding-bottom:6px;">Hello ${escapeHtml(driverName)},</div>
            <div style="font-size:14.5px;color:${BRAND.body};padding-bottom:16px;">You have been allocated to a new trip through ${escapeHtml(appName)}.</div>
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 16px 0;">
              <tr>
                <td style="background-color:#fff5ec;border:1px solid #f0a875;border-radius:12px;padding:13px 16px;font-size:14px;line-height:1.55;color:${BRAND.ink};">
                  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                    <tr>
                      <td width="24" valign="top" style="padding:2px 4px 4px 0;font-size:14px;">&#128205;</td>
                      <td valign="top" style="padding:2px 0 4px 0;font-size:14px;color:${BRAND.ink};"><strong>From:</strong> ${escapeHtml(fromLocation)}</td>
                    </tr>
                    <tr>
                      <td width="24" valign="top" style="padding:2px 4px 0 0;font-size:14px;">&#128681;</td>
                      <td valign="top" style="padding:2px 0 0 0;font-size:14px;color:${BRAND.ink};"><strong>To:</strong> ${escapeHtml(toLocation)}</td>
                    </tr>
                  </table>
                </td>
              </tr>
            </table>
            ${locationButtonsHtml}
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-bottom:1px solid #f2b082;margin-bottom:12px;">
              <tr>
                <td style="padding-bottom:7px;font-size:16px;font-weight:700;color:${BRAND.ink};">&#128663; Trip Details</td>
              </tr>
            </table>
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
              ${rowsHtml}
            </table>
            ${directionsHtml}
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-top:1px solid #f2d5be;margin-top:4px;margin-bottom:14px;">
              <tr>
                <td style="padding-top:12px;font-size:14px;line-height:1.5;color:${BRAND.ink};">&#128663; Please reach the pickup location on time and have a safe journey.</td>
              </tr>
            </table>
            <div style="color:${BRAND.body};font-size:14px;line-height:1.6;">
              Regards,<br>
              <strong style="color:${BRAND.ink};">${escapeHtml(appName)} &ndash; Booking Management System</strong><br>
              <span style="color:${BRAND.muted};font-style:italic;">Every journey, made easy.</span>
            </div>`;

  const inlineLogo = logoAttachment();

  return {
    subject: `${appName}: ${title}`,
    text,
    attachments: inlineLogo ? [inlineLogo] : [],
    html: shell({
      title,
      preheader: `Trip ${bookingId}: ${fromLocation} to ${toLocation}.`,
      bodyHtml,
      showLogo: Boolean(inlineLogo),
    }),
  };
}

module.exports = {
  EMAIL_BRAND_NAME,
  LOGO_CID,
  logoAttachment,
  otpEmail,
  otpText,
  noticeEmail,
  bookingConfirmedAdminEmail,
  driverAllocatedEmail,
  buildLocationUrl,
  buildDirectionsUrl,
  shell,
  escapeHtml,
  BRAND,
  GRADIENT,
  PILL_GRADIENT,
};
