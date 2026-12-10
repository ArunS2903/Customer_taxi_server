'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

process.env.NODE_ENV = 'test';
process.env.WHATSAPP_PROVIDER = 'mock';
process.env.WHATSAPP_TOKEN = 'test-whatsapp-token';
process.env.WHATSAPP_PHONE_NUMBER_ID = '123456789';
process.env.WHATSAPP_API_VERSION = 'v25.0';
process.env.WHATSAPP_OTP_TEMPLATE = 'verification_code';
process.env.WHATSAPP_OTP_LANGUAGE = 'en_US';
process.env.OTP_PHONE_DELIVERY = 'whatsapp';
process.env.DEV_EXPOSE_OTP = 'true';

const Otp = require('../src/models/Otp');
const { env } = require('../src/config/env');
const whatsappProvider = require('../src/services/whatsapp.provider');
const { requestOtp } = require('../src/services/otp.service');

test('registration and login phone OTPs are sent via WhatsApp', async () => {
  const originals = {
    findOne: Otp.findOne,
    countDocuments: Otp.countDocuments,
    updateMany: Otp.updateMany,
    create: Otp.create,
    deleteOne: Otp.deleteOne,
    sendWhatsApp: whatsappProvider.sendWhatsApp,
  };
  const sent = [];
  const disclosedCodes = [];
  let sequence = 0;

  Otp.findOne = () => ({ sort: () => ({ lean: async () => null }) });
  Otp.countDocuments = async () => 0;
  Otp.updateMany = async () => ({});
  Otp.create = async () => ({ _id: `otp_${++sequence}` });
  Otp.deleteOne = async () => ({});
  whatsappProvider.sendWhatsApp = async (message) => {
    sent.push(message);
    return { mocked: true };
  };

  try {
    for (const purpose of ['register', 'login']) {
      const result = await requestOtp({
        channel: 'sms',
        destination: '+919876543210',
        purpose,
      });

      assert.equal(result.deliveryChannel, 'whatsapp');
      assert.equal(result.deliveredTo, '+91••••••••10');
      assert.match(result.devOtp, /^\d{6}$/);
      disclosedCodes.push(result.devOtp);
    }

    assert.deepEqual(
      sent.map(({ to }) => to),
      ['+919876543210', '+919876543210']
    );
    assert.deepEqual(sent.map(({ code }) => code), disclosedCodes);
    assert.ok(sent.every(({ code }) => /^\d{6}$/.test(code)));
  } finally {
    Object.assign(Otp, {
      findOne: originals.findOne,
      countDocuments: originals.countDocuments,
      updateMany: originals.updateMany,
      create: originals.create,
      deleteOne: originals.deleteOne,
    });
    whatsappProvider.sendWhatsApp = originals.sendWhatsApp;
  }
});

test('Cloud API sends an authentication-template body and copy-code button', async () => {
  const originalFetch = global.fetch;
  const originalProvider = env.whatsapp.provider;
  let request;
  env.whatsapp.provider = 'cloud';
  global.fetch = async (url, options) => {
    request = { url, options };
    return {
      ok: true,
      json: async () => ({ messages: [{ id: 'wamid.test-message' }] }),
    };
  };

  try {
    const result = await whatsappProvider.sendWhatsApp({
      to: '+919876543210',
      code: '428193',
    });

    assert.equal(result.mocked, false);
    assert.equal(result.providerMessageId, 'wamid.test-message');
    assert.equal(
      request.url,
      'https://graph.facebook.com/v25.0/123456789/messages'
    );
    assert.equal(request.options.headers.Authorization, 'Bearer test-whatsapp-token');
    const body = JSON.parse(request.options.body);
    assert.equal(body.messaging_product, 'whatsapp');
    assert.equal(body.to, '919876543210');
    assert.equal(body.template.name, 'verification_code');
    assert.equal(body.template.language.code, 'en_US');
    assert.equal(body.template.components[0].parameters[0].text, '428193');
    assert.equal(body.template.components[1].sub_type, 'url');
    assert.equal(body.template.components[1].parameters[0].text, '428193');
  } finally {
    global.fetch = originalFetch;
    env.whatsapp.provider = originalProvider;
  }
});
