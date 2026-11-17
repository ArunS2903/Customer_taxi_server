'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

process.env.NODE_ENV = 'test';
process.env.SMS_PROVIDER = 'twilio';
process.env.OTP_PHONE_DELIVERY = 'sms';
process.env.TWILIO_ACCOUNT_SID = 'AC00000000000000000000000000000000';
process.env.TWILIO_AUTH_TOKEN = 'test-auth-token';
process.env.TWILIO_FROM_NUMBER = '+15005550006';

const Otp = require('../src/models/Otp');
const smsProvider = require('../src/services/sms.provider');
const { requestOtp } = require('../src/services/otp.service');

test('trial-account recipient restriction returns an actionable OTP error', async () => {
  const originalFetch = global.fetch;
  const originals = {
    findOne: Otp.findOne,
    countDocuments: Otp.countDocuments,
    updateMany: Otp.updateMany,
    create: Otp.create,
    deleteOne: Otp.deleteOne,
  };
  let deletedOtpId;

  Otp.findOne = () => ({ sort: () => ({ lean: async () => null }) });
  Otp.countDocuments = async () => 0;
  Otp.updateMany = async () => ({});
  Otp.create = async () => ({ _id: 'otp-test-id' });
  Otp.deleteOne = async ({ _id }) => {
    deletedOtpId = _id;
  };
  global.fetch = async () => ({
    ok: false,
    status: 400,
    json: async () => ({
      code: 21608,
      message: 'No Twilio trial phone number is assigned for messaging to this destination number.',
    }),
  });

  try {
    await assert.rejects(
      requestOtp({
        channel: 'sms',
        destination: '+15555550100',
        purpose: 'login',
      }),
      (error) => {
        assert.equal(error.statusCode, 502);
        assert.equal(error.code, 'OTP_RECIPIENT_NOT_VERIFIED');
        assert.match(error.message, /verified recipient numbers/);
        return true;
      }
    );
    assert.equal(deletedOtpId, 'otp-test-id');
  } finally {
    global.fetch = originalFetch;
    Object.assign(Otp, originals);
  }
});
