'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

process.env.NODE_ENV = 'test';
process.env.WHATSAPP_PROVIDER = 'mock';
process.env.WHATSAPP_TOKEN = 'test-whatsapp-token';
process.env.WHATSAPP_PHONE_NUMBER_ID = '123456789';
process.env.EMAIL_PROVIDER = 'mock';
// The deployment policy under test: WhatsApp first, the account email after it.
process.env.OTP_PHONE_DELIVERY = 'whatsapp,email';
process.env.DEV_EXPOSE_OTP = 'true';

const Otp = require('../src/models/Otp');
const { env } = require('../src/config/env');
const whatsappProvider = require('../src/services/whatsapp.provider');
const emailProvider = require('../src/services/email.provider');
const { requestOtp, resolveDeliveryChain } = require('../src/services/otp.service');

/** Replaces the Otp model's database calls; returns a restore function. */
function stubOtpModel() {
  const originals = {
    findOne: Otp.findOne,
    countDocuments: Otp.countDocuments,
    updateMany: Otp.updateMany,
    create: Otp.create,
    deleteOne: Otp.deleteOne,
  };
  const deleted = [];
  let sequence = 0;

  Otp.findOne = () => ({ sort: () => ({ lean: async () => null }) });
  Otp.countDocuments = async () => 0;
  Otp.updateMany = async () => ({});
  Otp.create = async () => ({ _id: `otp_${++sequence}` });
  Otp.deleteOne = async ({ _id }) => {
    deleted.push(_id);
  };

  return { deleted, restore: () => Object.assign(Otp, originals) };
}

test('OTP_PHONE_DELIVERY takes an ordered chain', () => {
  assert.deepEqual(env.otp.phoneDeliveryChain, ['whatsapp', 'email']);
});

test('a phone OTP goes to WhatsApp while WhatsApp accepts it', async () => {
  const otpStub = stubOtpModel();
  const originals = {
    sendWhatsApp: whatsappProvider.sendWhatsApp,
    sendEmail: emailProvider.sendEmail,
  };
  const whatsappSends = [];
  let emailSends = 0;

  whatsappProvider.sendWhatsApp = async (message) => {
    whatsappSends.push(message);
    return { mocked: true };
  };
  emailProvider.sendEmail = async () => {
    emailSends += 1;
    return { mocked: true };
  };

  try {
    const result = await requestOtp({
      channel: 'sms',
      destination: '+919876543210',
      purpose: 'register',
      deliveryEmail: 'rider@example.com',
    });

    assert.equal(result.deliveryChannel, 'whatsapp');
    assert.equal(result.deliveredTo, '+91••••••••10');
    assert.equal(whatsappSends.length, 1);
    assert.equal(whatsappSends[0].to, '+919876543210');
    assert.equal(whatsappSends[0].code, result.devOtp);
    // The fallback is a fallback: a healthy WhatsApp send never emails too.
    assert.equal(emailSends, 0);
    assert.equal(otpStub.deleted.length, 0);
  } finally {
    otpStub.restore();
    Object.assign(whatsappProvider, originals);
    Object.assign(emailProvider, { sendEmail: originals.sendEmail });
  }
});

test('a refused WhatsApp send falls back to the account email, same code', async () => {
  const otpStub = stubOtpModel();
  const originals = {
    sendWhatsApp: whatsappProvider.sendWhatsApp,
    sendEmail: emailProvider.sendEmail,
  };
  const emailSends = [];

  whatsappProvider.sendWhatsApp = async () => {
    throw new Error('WhatsApp Cloud API rejected the message (HTTP 400, error 132001).');
  };
  emailProvider.sendEmail = async (message) => {
    emailSends.push(message);
    return { mocked: true };
  };

  try {
    const result = await requestOtp({
      channel: 'sms',
      destination: '+919876543210',
      purpose: 'register',
      deliveryEmail: 'rider@example.com',
    });

    assert.equal(result.deliveryChannel, 'email');
    assert.equal(result.deliveredTo, 'ri•••@example.com');
    assert.equal(emailSends.length, 1);
    assert.equal(emailSends[0].to, 'rider@example.com');
    // The code was minted once and survives the fallback, so the customer can
    // use whichever message reaches them.
    assert.ok(emailSends[0].text.includes(result.devOtp));
    // The row stays: a delivered code must still be verifiable.
    assert.equal(otpStub.deleted.length, 0);
  } finally {
    otpStub.restore();
    Object.assign(whatsappProvider, originals);
    Object.assign(emailProvider, { sendEmail: originals.sendEmail });
  }
});

test('the code is retired only when every transport refuses it', async () => {
  const otpStub = stubOtpModel();
  const originals = {
    sendWhatsApp: whatsappProvider.sendWhatsApp,
    sendEmail: emailProvider.sendEmail,
  };

  whatsappProvider.sendWhatsApp = async () => {
    throw new Error('WhatsApp Cloud API rejected the message.');
  };
  emailProvider.sendEmail = async () => {
    throw new Error('SMTP AUTH failed.');
  };

  try {
    await assert.rejects(
      requestOtp({
        channel: 'sms',
        destination: '+919876543210',
        purpose: 'register',
        deliveryEmail: 'rider@example.com',
      }),
      (err) => {
        assert.equal(err.code, 'OTP_DELIVERY_FAILED');
        assert.equal(err.statusCode, 500);
        // The provider's own text names credentials and template ids; it
        // belongs in the log, not in the response.
        assert.ok(!/SMTP|WhatsApp Cloud/.test(err.message));
        return true;
      }
    );

    assert.equal(otpStub.deleted.length, 1);
  } finally {
    otpStub.restore();
    Object.assign(whatsappProvider, originals);
    Object.assign(emailProvider, { sendEmail: originals.sendEmail });
  }
});

test('an email step with no address is dropped, not attempted and failed', () => {
  // A customer who never gave an email address still gets the WhatsApp code.
  const chain = resolveDeliveryChain({
    channel: 'sms',
    destination: '+919876543210',
    deliveryEmail: null,
  });

  assert.deepEqual(chain, [{ via: 'whatsapp', to: '+919876543210' }]);
});

test('an email-only chain with no address asks for one instead of guessing', () => {
  const original = env.otp.phoneDeliveryChain;
  env.otp.phoneDeliveryChain = ['email'];

  try {
    assert.throws(
      () =>
        resolveDeliveryChain({
          channel: 'sms',
          destination: '+919876543210',
          deliveryEmail: '',
        }),
      (err) => {
        assert.equal(err.code, 'OTP_NO_EMAIL_ON_ACCOUNT');
        assert.equal(err.statusCode, 400);
        return true;
      }
    );
  } finally {
    env.otp.phoneDeliveryChain = original;
  }
});
