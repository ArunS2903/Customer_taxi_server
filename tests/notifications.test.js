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
process.env.SMTP_USER = 'arunsivalingam29@gmail.com';
process.env.EMAIL_FROM = 'PP Travels Service <arunsivalingam29@gmail.com>';

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const { smsTemplates } = require('../src/services/notification.service');
const emailProvider = require('../src/services/email.provider');
const emailTemplate = require('../src/services/emailTemplate.service');
const { BOOKING_STATUS, PAYMENT_STATUS } = require('../src/constants/domain');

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
    assert.equal(from.address, 'arunsivalingam29@gmail.com');
    assert.equal(from.header, '"PP Travels Service" <arunsivalingam29@gmail.com>');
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

  test('is laid out with inline styles, which is all Gmail keeps', () => {
    const { html } = emailTemplate.otpEmail({ code: '000000', purpose: 'login', minutes: 5 });
    assert.ok(!/<style/i.test(html), 'a <style> block would be stripped by Gmail');
    assert.match(html, /background-color:#d8102b/);
    // The brand gradient, with a solid colour behind it for clients that
    // drop background-image.
    assert.match(html, /linear-gradient\(135deg, #fd6a3e/);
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
