'use strict';

/**
 * The text messages an administrator's status change sends, and the branded
 * email a one-time code arrives in.
 *
 * Set before the first require: config/env.js reads process.env once, at
 * module load.
 */
process.env.APP_NAME = 'PP Track';
process.env.EMAIL_SENDER_NAME = 'PP Travels Service';
process.env.SMTP_USER = 'pptrack2026@gmail.com';
process.env.EMAIL_FROM = 'PP Travels Service <pptrack2026@gmail.com>';

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const Admin = require('../src/models/Admin');
const adminNotificationService = require('../src/services/adminNotification.service');
const { smsTemplates } = require('../src/services/notification.service');
const emailProvider = require('../src/services/email.provider');
const emailTemplate = require('../src/services/emailTemplate.service');
const { BOOKING_STATUS, PAYMENT_STATUS } = require('../src/constants/domain');
const { ADMIN_STATUS } = require('../src/constants/admin');

function booking(overrides = {}) {
  return {
    bookingCode: 'TX-000042',
    bookingStatus: BOOKING_STATUS.CONFIRMED,
    paymentStatus: PAYMENT_STATUS.PENDING,
    vehicleTypeName: 'Sedan',
    vehicle: { name: 'Tembo 1500', registrationNumber: 'TN45AZ7854' },
    pickup: { address: 'Gandhipuram, Coimbatore, Tamil Nadu 641012' },
    hire: {
      startAt: new Date('2026-12-01T09:00:00.000Z'),
      endAt: new Date('2026-12-03T09:00:00.000Z'),
      days: 2,
    },
    estimatedFare: 3200,
    displayFare: 3200,
    fareBreakdown: { currencySymbol: '₹' },
    ...overrides,
  };
}

describe('status-change SMS', () => {
  test('every status produces a message, and it names the booking', () => {
    for (const status of Object.values(BOOKING_STATUS)) {
      const message = smsTemplates.statusChanged(
        booking({ bookingStatus: status, cancellation: { fee: 0 } })
      );

      assert.equal(typeof message, 'string', `${status} produced no message`);
      assert.ok(message.length > 0, `${status} produced an empty message`);
      assert.ok(
        message.includes('TX-000042'),
        `${status} message does not name the booking: ${message}`
      );
    }
  });

  test('the wording reflects the status the admin chose', () => {
    const confirmed = smsTemplates.statusChanged(
      booking({ bookingStatus: BOOKING_STATUS.CONFIRMED })
    );
    assert.match(confirmed, /CONFIRMED/);
    assert.match(confirmed, /Tembo 1500 \(TN45AZ7854\)/);

    const started = smsTemplates.statusChanged(
      booking({ bookingStatus: BOOKING_STATUS.IN_PROGRESS })
    );
    assert.match(started, /has started/);

    const arrived = smsTemplates.statusChanged(
      booking({ bookingStatus: BOOKING_STATUS.DRIVER_ARRIVED })
    );
    assert.match(arrived, /driver has arrived/);
    // Only the leading component of the address: a formatted address runs to
    // three SMS segments on its own.
    assert.match(arrived, /Gandhipuram/);
    assert.ok(!arrived.includes('641012'));
  });

  test('every message carries the brand name', () => {
    const message = smsTemplates.statusChanged(
      booking({ bookingStatus: BOOKING_STATUS.IN_PROGRESS })
    );
    assert.match(message, /PP Track/);
  });

  test('a completed booking says what is still owed, or thanks them', () => {
    const unpaid = smsTemplates.statusChanged(
      booking({ bookingStatus: BOOKING_STATUS.COMPLETED })
    );
    assert.match(unpaid, /Amount due/);

    const paid = smsTemplates.statusChanged(
      booking({
        bookingStatus: BOOKING_STATUS.COMPLETED,
        paymentStatus: PAYMENT_STATUS.PAID,
      })
    );
    assert.match(paid, /Payment of .*3200 received/);
  });

  test('a driver-assigned move names the driver when there is one', () => {
    const withDriver = smsTemplates.statusChanged(
      booking({
        bookingStatus: BOOKING_STATUS.DRIVER_ASSIGNED,
        driver: { name: 'Ravi Kumar', phone: '+919876500001' },
      })
    );
    assert.match(withDriver, /Ravi Kumar/);
    assert.match(withDriver, /\+919876500001/);

    const withoutDriver = smsTemplates.statusChanged(
      booking({ bookingStatus: BOOKING_STATUS.DRIVER_ASSIGNED })
    );
    assert.match(withoutDriver, /DRIVER ASSIGNED/);
  });

  test('a cancellation reuses the cancellation wording, fee and all', () => {
    const free = smsTemplates.statusChanged(
      booking({ bookingStatus: BOOKING_STATUS.CANCELLED, cancellation: { fee: 0 } })
    );
    assert.match(free, /No cancellation fee/);

    const charged = smsTemplates.statusChanged(
      booking({ bookingStatus: BOOKING_STATUS.CANCELLED, cancellation: { fee: 30 } })
    );
    assert.match(charged, /cancellation fee of .*30/);
  });

  test('an unrecognised status still produces something sendable', () => {
    const message = smsTemplates.statusChanged(
      booking({ bookingStatus: 'Awaiting Inspection' })
    );
    assert.match(message, /Awaiting Inspection/);
    assert.match(message, /TX-000042/);
  });
});

describe('the sender address', () => {
  /**
   * Gmail rewrites a `From` it does not own, so the display name is ours and
   * the address is always the authenticated account. A deployment that sets
   * EMAIL_FROM to some other address gets its display name honoured and its
   * address quietly ignored - which is what Gmail would have done anyway, and
   * is better stated here than discovered in a customer's inbox.
   */
  test('uses the brand name and the authenticated account', () => {
    const from = emailProvider.resolveFrom();
    assert.equal(from.name, 'PP Travels Service');
    assert.equal(from.address, 'pptrack2026@gmail.com');
    assert.equal(from.header, '"PP Travels Service" <pptrack2026@gmail.com>');
  });

  test('parses both address forms', () => {
    assert.deepEqual(emailProvider.parseAddress('Name <a@b.com>'), {
      name: 'Name',
      address: 'a@b.com',
    });
    assert.deepEqual(emailProvider.parseAddress('a@b.com'), { name: '', address: 'a@b.com' });
  });
});

describe('the one-time code email', () => {
  /**
   * The subject used to open with the bare code, for lock-screen readability.
   * It was moved behind the brand name because a subject starting with six
   * digits is a phishing shape Gmail scores on, and a code that lands in Spam
   * raises no notification at all - which costs more than the ten characters
   * it now sits behind. It is still well inside a notification preview.
   */
  test('names the sender before the code, and keeps the code readable early', () => {
    const { subject } = emailTemplate.otpEmail({
      code: '428193',
      purpose: 'login',
      minutes: 5,
    });

    assert.equal(subject, 'PP Track: 428193 is your sign-in code');
    assert.ok(!/^\d/.test(subject), 'a subject may not open with a digit');
    assert.ok(subject.indexOf('428193') < 15, 'the code must stay early enough to preview');
  });

  test('names the code for what it is, per purpose', () => {
    const subjectFor = (purpose) =>
      emailTemplate.otpEmail({ code: '428193', purpose, minutes: 5 }).subject;

    assert.match(subjectFor('register'), /verification code$/);
    assert.match(subjectFor('reset_password'), /password reset code$/);
  });

  test('carries the code, the brand and the expiry in the body', () => {
    const { html } = emailTemplate.otpEmail({
      code: '428193',
      purpose: 'login',
      minutes: 5,
      maskedIdentifier: '+91••••••10',
    });

    assert.match(html, /428193/);
    assert.match(html, /PP Track/);
    assert.match(html, /5 minutes/);
    // The masked number, so a customer can tell which account it is for.
    assert.match(html, /\+91/);
  });

  test('is laid out with inline styles using the PP Track logo colours', () => {
    const { html } = emailTemplate.otpEmail({ code: '000000', purpose: 'login', minutes: 5 });
    assert.ok(!/<style/i.test(html), 'a <style> block would be stripped by Gmail');
    assert.match(html, /background-color:#c91c00/);
    // Flame orange -> red -> crimson -> charcoal sampled from the PP Track logo.
    assert.match(html, /linear-gradient\(135deg, #f06000 0%, #d91400 38%, #a80d00 68%, #181818 100%\)/);
    assert.ok(!/PP Travels/i.test(html), 'email template must use PP Track instead of PP Travels');
    assert.ok(!/#f33685|#e63199|#9b3dbb/i.test(html), 'old pink/purple gradient should be removed');
  });

  test('hides the code from the inbox preview line', () => {
    const { html } = emailTemplate.otpEmail({ code: '428193', purpose: 'login', minutes: 5 });
    const preheader = /visibility:hidden[^>]*>([^<]*)</.exec(html);
    assert.ok(preheader, 'no preheader found');
    assert.ok(
      !preheader[1].includes('428193'),
      'the preheader puts the code in the inbox list, where anyone can read it'
    );
  });

  test('escapes anything interpolated into the page', () => {
    const { html } = emailTemplate.otpEmail({
      code: '123456',
      purpose: 'login',
      minutes: 5,
      maskedIdentifier: '<script>alert(1)</script>',
    });
    assert.ok(!html.includes('<script>'), 'an identifier was interpolated unescaped');
    assert.match(html, /&lt;script&gt;/);
  });

  test('the plain-text fallback says the same thing', () => {
    const text = emailTemplate.otpText({ code: '428193', purpose: 'login', minutes: 5 });
    assert.match(text, /428193/);
    assert.match(text, /PP Track/);
    assert.match(text, /sign-in code/);
    assert.match(text, /Do not share it/);
  });
});

describe('customer web admin booking confirmation email', () => {
  test('renders the exact template wording and booking details in plain text and HTML', () => {
    const { subject, text, html } = emailTemplate.bookingConfirmedAdminEmail(
      booking({
        bookingCode: 'TX-000105',
        customerName: 'Arun Kumar',
        customerPhone: '+919876543210',
        pickup: { address: 'Gandhipuram, Coimbatore' },
        destination: { address: 'Ooty Bus Stand, Nilgiris' },
        vehicleTypeName: 'SUV',
        hire: {
          startAt: new Date('2026-12-28T09:30:00.000Z'),
          endAt: new Date('2026-12-30T18:00:00.000Z'),
          days: 3,
        },
      })
    );

    assert.equal(subject, 'PP Track: New Booking Confirmed - TX-000105');

    assert.ok(text.startsWith('Hello Admin,\n\nA new customer booking has been successfully confirmed through the PP Track Customer Website.'));
    assert.ok(text.includes('\nBooking Details\n'));
    assert.ok(text.includes('- Booking ID: TX-000105'));
    assert.ok(text.includes('- Customer Name: Arun Kumar'));
    assert.ok(text.includes('- Phone Number: +91 98765 43210'));
    assert.ok(text.includes('- Pickup Location: Gandhipuram, Coimbatore'));
    assert.ok(text.includes('- Drop Location: Ooty Bus Stand, Nilgiris'));
    assert.ok(text.includes('- Pickup Date & Time: '));
    assert.ok(text.includes('- Return Date: '));
    assert.ok(text.includes('- Vehicle Type: SUV'));
    assert.ok(text.includes('\nStatus: Confirmed\n'));
    assert.ok(text.includes('Please review the booking and proceed with the necessary arrangements.'));
    assert.ok(text.endsWith('Regards,\nPP Track – Booking Management System\nEvery journey, made easy.'));

    assert.ok(!/<style/i.test(html), 'HTML email must stay inline-styled for Gmail');
    assert.match(html, /TX-000105/);
    assert.match(html, /Arun Kumar/);
    assert.match(html, /\+91 98765 43210/);
    assert.match(html, /Gandhipuram, Coimbatore/);
    assert.match(html, /Ooty Bus Stand, Nilgiris/);
    assert.match(html, /Status:<\/strong>\s*Confirmed/);
    assert.match(html, /PP Track &ndash; Booking Management System/);
    assert.match(html, /Every journey, made easy\./);
  });

  test('escapes HTML-sensitive fields and falls back to N/A when optional fields are missing', () => {
    const { text, html } = emailTemplate.bookingConfirmedAdminEmail({
      bookingCode: 'TX-000106',
      customerName: '<script>alert(1)</script>',
      pickup: { address: 'Point A & B' },
      destination: {},
    });

    assert.ok(text.includes('- Phone Number: N/A'));
    assert.ok(text.includes('- Drop Location: N/A'));
    assert.ok(text.includes('- Return Date: N/A'));
    assert.ok(text.includes('- Vehicle Type: N/A'));
    assert.ok(!html.includes('<script>'));
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(html, /Point A &amp; B/);
  });

  test('emails only active verified admins, deduplicates addresses, and isolates failures', async () => {
    const originalFind = Admin.find;
    const originalSendEmail = emailProvider.sendEmail;
    const sentTo = [];
    let capturedQuery = null;

    Admin.find = (query) => {
      capturedQuery = query;
      return {
        select: () => ({
          lean: async () => [
            { email: 'admin1@pptrack.com' },
            { email: 'ADMIN1@pptrack.com ' },
            { email: 'admin2@pptrack.com' },
            { email: '' },
          ],
        }),
      };
    };

    emailProvider.sendEmail = async (payload) => {
      sentTo.push(payload.to);
      if (payload.to === 'admin1@pptrack.com') {
        throw new Error('temporary SMTP failure');
      }
      return { mocked: true };
    };

    try {
      const results = await adminNotificationService.notifyAdminsBookingConfirmedByEmail(
        booking({ bookingCode: 'TX-000107', customerName: 'Priya' })
      );

      assert.deepEqual(capturedQuery, {
        status: ADMIN_STATUS.ACTIVE,
        isEmailVerified: true,
      });
      assert.deepEqual(sentTo, ['admin1@pptrack.com', 'admin2@pptrack.com']);
      assert.deepEqual(results, [
        { email: 'admin1@pptrack.com', sent: false, error: 'temporary SMTP failure' },
        { email: 'admin2@pptrack.com', sent: true, error: null },
      ]);
    } finally {
      Admin.find = originalFind;
      emailProvider.sendEmail = originalSendEmail;
    }
  });
});

describe('driver allocation email with directions', () => {
  test('builds a Google Maps driving directions URL using coordinates or addresses', () => {
    const coordUrl = emailTemplate.buildDirectionsUrl(
      { address: 'Rameswaram', latitude: 9.2876, longitude: 79.3129 },
      { address: 'Madurai', latitude: 9.9252, longitude: 78.1198 }
    );
    assert.ok(coordUrl.startsWith('https://www.google.com/maps/dir/?'));
    assert.ok(coordUrl.includes('origin=9.2876%2C79.3129'));
    assert.ok(coordUrl.includes('destination=9.9252%2C78.1198'));
    assert.ok(coordUrl.includes('travelmode=driving'));

    const addressUrl = emailTemplate.buildDirectionsUrl(
      { address: 'Rameswaram Bus Stand', latitude: 0, longitude: 0 },
      { address: 'Madurai Airport', latitude: 0, longitude: 0 }
    );
    assert.ok(addressUrl.includes('origin=Rameswaram+Bus+Stand'));
    assert.ok(addressUrl.includes('destination=Madurai+Airport'));

    assert.equal(emailTemplate.buildDirectionsUrl({}, {}), null);
  });

  test('renders trip details, From -> To locations, directions link, PP Track name, and logo colours', () => {
    const { subject, text, html, attachments } = emailTemplate.driverAllocatedEmail({
      driver: { fullName: 'Rahul Kumar', email: 'rahul@example.com' },
      booking: booking({
        bookingCode: 'TX-000201',
        customerName: 'Arun',
        customerPhone: '+917550341647',
        pickup: { address: 'Rameswaram, Tamil Nadu', latitude: 9.2876, longitude: 79.3129 },
        destination: { address: 'Madurai, Tamil Nadu', latitude: 9.9252, longitude: 78.1198 },
        vehicle: { name: 'Innova Crysta', registrationNumber: 'TN45AZ7854' },
        driver: { note: 'Reach 10 mins early' },
      }),
    });

    assert.equal(subject, 'PP Track: New Trip Assigned - TX-000201');
    assert.ok(text.includes('Hello Rahul Kumar,'));
    assert.ok(text.includes('- From Location: Rameswaram, Tamil Nadu'));
    assert.ok(text.includes('- To Location: Madurai, Tamil Nadu'));
    assert.ok(text.includes('- Customer Phone: +91 75503 41647'));
    assert.ok(text.includes('- Vehicle: Innova Crysta (TN45AZ7854)'));
    assert.ok(text.includes('- Instructions: Reach 10 mins early'));
    assert.ok(text.includes('From Location: https://www.google.com/maps/search/?'));
    assert.ok(text.includes('To Location: https://www.google.com/maps/search/?'));
    assert.ok(text.includes('Directions (From -> To): https://www.google.com/maps/dir/?'));
    assert.ok(!/PP Travels/i.test(text));
    assert.ok(!/PP Travels/i.test(html));
    assert.match(html, /From Location<\/a>/);
    assert.match(html, /To Location<\/a>/);
    assert.match(html, /Open Directions \(From &rarr; To\)/);
    assert.match(html, /href="tel:\+917550341647"/);
    assert.match(html, /src="cid:pp-track-logo"/);
    assert.match(html, /border-radius:999px/);
    assert.match(html, /background-color:#c91c00/);
    assert.match(html, /#f06000/);
    assert.match(html, /#181818/);
    assert.equal(attachments.length, 1);
    assert.equal(attachments[0].contentId, 'pp-track-logo');

    const mime = emailProvider.buildMimeMessage({
      from: emailProvider.resolveFrom(),
      to: 'rahul@example.com',
      subject,
      text,
      html,
      attachments,
    });
    assert.match(mime.headers, /multipart\/related; type="multipart\/alternative"/);
    assert.match(mime.body, /Content-ID: <pp-track-logo>/);
    assert.match(mime.body, /Content-Disposition: inline; filename="pp-track-logo\.png"/);
  });

  test('builds individual From/To Google Maps pin URLs', () => {
    const coordPin = emailTemplate.buildLocationUrl({
      address: 'Rameswaram',
      latitude: 9.2876,
      longitude: 79.3129,
    });
    assert.equal(
      coordPin,
      'https://www.google.com/maps/search/?api=1&query=9.2876%2C79.3129'
    );

    const addressPin = emailTemplate.buildLocationUrl({
      address: 'Goa, India',
      latitude: 0,
      longitude: 0,
    });
    assert.equal(
      addressPin,
      'https://www.google.com/maps/search/?api=1&query=Goa%2C+India'
    );
    assert.equal(emailTemplate.buildLocationUrl({}), null);
  });

  test('always uses PP Track in templates even if APP_NAME env is outdated', () => {
    const { subject, text, html } = emailTemplate.bookingConfirmedAdminEmail(
      booking({ bookingCode: 'TX-000202', customerName: 'Arun' })
    );
    assert.ok(subject.startsWith('PP Track:'));
    assert.ok(text.includes('PP Track Customer Website'));
    assert.ok(html.includes('PP Track'));
    assert.ok(!/PP Travels/i.test(subject + text + html));
  });
});
