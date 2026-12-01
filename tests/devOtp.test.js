'use strict';

/**
 * The development-only OTP path: delivery mocked, code returned to the client.
 *
 * What is actually being checked here is that mocking *delivery* did not
 * quietly mock the *policy*. The code must still be randomly generated, six
 * digits, retired when a newer one is issued, expiring, attempt-capped and
 * verified on the server - and the disclosure itself must be impossible in
 * production. Those are the properties that make testing against a mock
 * meaningful rather than a different system wearing the same screens.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');

process.env.NODE_ENV = 'test';
process.env.SMS_PROVIDER = 'mock';
process.env.EMAIL_PROVIDER = 'mock';
process.env.OTP_PHONE_DELIVERY = 'sms';
process.env.DEV_EXPOSE_OTP = 'true';
process.env.OTP_LENGTH = '6';
process.env.OTP_TTL_SECONDS = '300';
process.env.OTP_MAX_ATTEMPTS = '5';
process.env.OTP_RESEND_COOLDOWN_SECONDS = '30';
process.env.OTP_MAX_PER_HOUR = '60';

const Otp = require('../src/models/Otp');
const { sha256 } = require('../src/utils/password');
const otpService = require('../src/services/otp.service');

const DESTINATION = '+919876500001';

/**
 * A stand-in for the `otps` collection, held in memory.
 *
 * Only the handful of operations requestOtp/verifyOtp actually perform are
 * implemented, and the documents carry a real `isExpired()`, so expiry is
 * tested through the service's own rule rather than a reimplementation of it.
 */
function installFakeStore() {
  const originals = {
    findOne: Otp.findOne,
    countDocuments: Otp.countDocuments,
    updateMany: Otp.updateMany,
    create: Otp.create,
    deleteOne: Otp.deleteOne,
  };

  const rows = [];
  let sequence = 0;

  const matches = (row, query) =>
    Object.entries(query).every(([key, expected]) => {
      if (expected === null) return row[key] === null || row[key] === undefined;
      return row[key] === expected;
    });

  const newest = (query) =>
    rows
      .filter((row) => matches(row, query))
      .sort((a, b) => b.createdAt - a.createdAt)[0] || null;

  Otp.create = async (doc) => {
    const row = {
      ...doc,
      _id: `otp_${(sequence += 1)}`,
      attempts: 0,
      consumedAt: null,
      verificationToken: null,
      verificationTokenExpiresAt: null,
      createdAt: new Date(Date.now() + sequence),
      isExpired() {
        return this.expiresAt.getTime() <= Date.now();
      },
      async save() {
        return this;
      },
    };
    rows.push(row);
    return row;
  };

  /**
   * requestOtp reads the newest row through `.sort().lean()`; verifyOtp awaits
   * `.sort()` directly and consumeVerificationToken calls `.select()`. One
   * thenable chain serves all three.
   */
  Otp.findOne = (query) => {
    const resolveRow = () => newest(query);
    const chain = {
      sort: () => chain,
      select: () => chain,
      lean: async () => resolveRow(),
      then: (onFulfilled, onRejected) =>
        Promise.resolve(resolveRow()).then(onFulfilled, onRejected),
    };
    return chain;
  };

  Otp.countDocuments = async (query) => rows.filter((row) => matches(row, { destination: query.destination })).length;

  Otp.updateMany = async (query, update) => {
    const set = update.$set || {};
    for (const row of rows) {
      if (matches(row, query)) Object.assign(row, set);
    }
    return { acknowledged: true };
  };

  Otp.deleteOne = async ({ _id }) => {
    const index = rows.findIndex((row) => row._id === _id);
    if (index >= 0) rows.splice(index, 1);
    return { deletedCount: index >= 0 ? 1 : 0 };
  };

  return {
    rows,
    restore() {
      Object.assign(Otp, originals);
    },
  };
}

const request = (overrides = {}) =>
  otpService.requestOtp({
    channel: 'sms',
    destination: DESTINATION,
    purpose: 'login',
    ...overrides,
  });

const verify = (code, overrides = {}) =>
  otpService.verifyOtp({
    destination: DESTINATION,
    purpose: 'login',
    code,
    ...overrides,
  });

test('a mocked provider returns the generated code as devOtp', async () => {
  const store = installFakeStore();
  try {
    const result = await request();

    assert.match(result.devOtp, /^\d{6}$/, 'devOtp should be a six digit code');
    assert.equal(result.deliveryChannel, 'sms');
    assert.equal(result.expiresInSeconds, 300);
    assert.equal(result.resendInSeconds, 30);

    // Disclosed, but never stored in the clear: the row holds only a digest.
    assert.equal(store.rows.length, 1);
    assert.equal(store.rows[0].codeHash, sha256(result.devOtp));
    assert.equal(store.rows[0].code, undefined);
  } finally {
    store.restore();
  }
});

test('codes are random, not a fixed development constant', async () => {
  const store = installFakeStore();
  try {
    const codes = new Set();
    for (let i = 0; i < 12; i += 1) {
      const result = await request({ destination: `+9198765001${String(i).padStart(2, '0')}` });
      codes.add(result.devOtp);
    }
    // A fixed or sequential code would collapse this to one or two values.
    assert.ok(codes.size >= 10, `expected about 12 distinct codes, got ${codes.size}`);
  } finally {
    store.restore();
  }
});

test('the disclosed code is what the server actually verifies', async () => {
  const store = installFakeStore();
  try {
    const { devOtp } = await request();
    const verification = await verify(devOtp);

    assert.match(verification.verificationToken, /^[0-9a-f]{64}$/);
    assert.ok(store.rows[0].consumedAt, 'a verified code must be consumed');
  } finally {
    store.restore();
  }
});

test('a wrong code is rejected, counted, and eventually exhausted', async () => {
  const store = installFakeStore();
  try {
    const { devOtp } = await request();
    const wrong = devOtp === '000000' ? '111111' : '000000';

    await assert.rejects(verify(wrong), (error) => {
      assert.equal(error.code, 'OTP_INCORRECT');
      assert.equal(error.details.attemptsRemaining, 4);
      return true;
    });
    assert.equal(store.rows[0].attempts, 1);

    for (let i = 0; i < 4; i += 1) {
      await assert.rejects(verify(wrong));
    }

    // Cap reached: the correct code no longer helps, which is the point.
    await assert.rejects(verify(devOtp), (error) => {
      assert.equal(error.code, 'OTP_ATTEMPTS_EXCEEDED');
      return true;
    });
  } finally {
    store.restore();
  }
});

test('an expired code is refused even though it was disclosed', async () => {
  const store = installFakeStore();
  try {
    const { devOtp } = await request();
    // Wind the row's expiry into the past rather than waiting five minutes.
    store.rows[0].expiresAt = new Date(Date.now() - 1000);

    await assert.rejects(verify(devOtp), (error) => {
      assert.equal(error.code, 'OTP_EXPIRED');
      return true;
    });
  } finally {
    store.restore();
  }
});

test('a resend issues a new code and retires the previous one', async () => {
  const store = installFakeStore();
  try {
    const first = await request();

    // Past the cooldown, so the resend is allowed; the cooldown itself is
    // covered by the next test.
    store.rows[0].resendAfter = new Date(Date.now() - 1000);

    const second = await request();
    assert.notEqual(second.devOtp, first.devOtp, 'a resend must mint a new code');

    assert.ok(store.rows[0].consumedAt, 'the previous code must be retired immediately');
    assert.equal(store.rows[1].consumedAt, null);

    // The old code is dead on arrival: it is no longer the live row, so the
    // newest-unconsumed lookup finds the new one and the digests disagree.
    await assert.rejects(verify(first.devOtp), (error) => {
      assert.equal(error.code, 'OTP_INCORRECT');
      return true;
    });

    // The new one works, and the failed attempt above did not cost it.
    const verification = await verify(second.devOtp);
    assert.ok(verification.verificationToken);
  } finally {
    store.restore();
  }
});

test('the resend cooldown is still enforced against a mocked provider', async () => {
  const store = installFakeStore();
  try {
    await request();
    await assert.rejects(request(), (error) => {
      assert.equal(error.statusCode, 429);
      assert.equal(error.code, 'OTP_COOLDOWN');
      assert.ok(error.details.retryAfterSeconds > 0);
      return true;
    });
  } finally {
    store.restore();
  }
});

/**
 * The disclosure gate itself.
 *
 * Reloaded per case, because `discloseDevCode` is derived once at load from
 * NODE_ENV and DEV_EXPOSE_OTP - which is precisely why no request can flip it.
 */
function withReloadedEnv(overrides, body) {
  const envPath = require.resolve('../src/config/env');
  const cached = require.cache[envPath];
  const saved = { ...process.env };
  delete require.cache[envPath];

  try {
    Object.assign(process.env, overrides);
    return body(require(envPath));
  } finally {
    delete require.cache[envPath];
    if (cached) require.cache[envPath] = cached;
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
  }
}

const discloseFlag = (overrides) =>
  withReloadedEnv(overrides, (module) => module.env.otp.discloseDevCode);

test('production never discloses the code, whatever DEV_EXPOSE_OTP says', () => {
  assert.equal(discloseFlag({ NODE_ENV: 'production', DEV_EXPOSE_OTP: 'true' }), false);
  assert.equal(discloseFlag({ NODE_ENV: 'production', DEV_EXPOSE_OTP: 'false' }), false);
});

test('development discloses the code by default and honours the opt-out', () => {
  assert.equal(discloseFlag({ NODE_ENV: 'development', DEV_EXPOSE_OTP: 'true' }), true);
  assert.equal(discloseFlag({ NODE_ENV: 'development', DEV_EXPOSE_OTP: '' }), true);
  assert.equal(discloseFlag({ NODE_ENV: 'development', DEV_EXPOSE_OTP: 'false' }), false);
});

test('a mocked provider is refused outright in production', () => {
  withReloadedEnv({ NODE_ENV: 'production', SMS_PROVIDER: 'mock' }, ({ assertRequiredConfig }) => {
    assert.throws(assertRequiredConfig, /SMS_PROVIDER=mock is not allowed in production/);
  });
});

test('the boot report names development OTP mode', () => {
  withReloadedEnv(
    { NODE_ENV: 'development', SMS_PROVIDER: 'mock', EMAIL_PROVIDER: 'mock', DEV_EXPOSE_OTP: 'true' },
    ({ configWarnings }) => {
      const warnings = configWarnings();
      assert.ok(
        warnings.some((line) => line.includes('DEVELOPMENT OTP MODE')),
        'startup should say plainly that nothing is being sent'
      );
    }
  );
});
