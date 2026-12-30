'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { afterEach, beforeEach, describe, test } = require('node:test');

process.env.NODE_ENV = 'test';
process.env.WHATSAPP_VERIFY_TOKEN = 'test-verify-token-12345';
process.env.WHATSAPP_APP_SECRET = 'test-app-secret-67890';
process.env.WHATSAPP_ACCESS_TOKEN = 'test-access-token-secret';
process.env.WHATSAPP_PHONE_NUMBER_ID = '100200300400';

const { createApp } = require('../src/app');
const logger = require('../src/config/logger');
const WhatsAppWebhookEvent = require('../src/models/WhatsAppWebhookEvent');
const webhookService = require('../src/services/whatsappWebhook.service');

const WEBHOOK_PATH = '/api/v1/webhooks/whatsapp';

function signPayload(rawBody, secret = process.env.WHATSAPP_APP_SECRET) {
  const digest = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return `sha256=${digest}`;
}

function makeMessagePayload({
  messageId = 'wamid.incoming.001',
  text = 'My OTP is 654321',
  from = '919876543210',
  phoneNumberId = '100200300400',
  timestamp = '1735460000',
} = {}) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba-123',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: {
                display_phone_number: '15550100000',
                phone_number_id: phoneNumberId,
              },
              contacts: [
                {
                  profile: { name: 'Sensitive Customer Name' },
                  wa_id: from,
                },
              ],
              messages: [
                {
                  from,
                  id: messageId,
                  timestamp,
                  text: { body: text },
                  type: 'text',
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

function makeStatusPayload({
  messageId = 'wamid.otp.001',
  status = 'delivered',
  recipientId = '919876543210',
  phoneNumberId = '100200300400',
  timestamp = '1735460100',
  errors,
} = {}) {
  const statusObj = {
    id: messageId,
    status,
    timestamp,
    recipient_id: recipientId,
    pricing: {
      billable: true,
      pricing_model: 'CBP',
      category: 'authentication',
    },
  };
  if (errors) statusObj.errors = errors;

  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba-123',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: {
                display_phone_number: '15550100000',
                phone_number_id: phoneNumberId,
              },
              statuses: [statusObj],
            },
          },
        ],
      },
    ],
  };
}

async function withServer(fn) {
  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function flushImmediate() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 15));
}

describe('WhatsApp Cloud API webhook', () => {
  const savedEnv = {};

  beforeEach(() => {
    savedEnv.verifyToken = process.env.WHATSAPP_VERIFY_TOKEN;
    savedEnv.appSecret = process.env.WHATSAPP_APP_SECRET;
    savedEnv.phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
    process.env.WHATSAPP_VERIFY_TOKEN = 'test-verify-token-12345';
    process.env.WHATSAPP_APP_SECRET = 'test-app-secret-67890';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '100200300400';
    webhookService.clearMemoryCache();
  });

  afterEach(() => {
    process.env.WHATSAPP_VERIFY_TOKEN = savedEnv.verifyToken;
    process.env.WHATSAPP_APP_SECRET = savedEnv.appSecret;
    process.env.WHATSAPP_PHONE_NUMBER_ID = savedEnv.phoneNumberId;
    webhookService.clearMemoryCache();
  });

  test('GET verification succeeds and returns exact hub.challenge as plain text', async () => {
    await withServer(async (baseUrl) => {
      const challenge = '1158201444';
      const url =
        `${baseUrl}${WEBHOOK_PATH}?hub.mode=subscribe` +
        `&hub.verify_token=${encodeURIComponent(process.env.WHATSAPP_VERIFY_TOKEN)}` +
        `&hub.challenge=${encodeURIComponent(challenge)}`;

      const response = await fetch(url);
      const body = await response.text();

      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type') || '', /^text\/plain/i);
      assert.equal(body, challenge);
    });
  });

  test('GET verification rejects invalid token, wrong mode, missing params, and array params with 403', async () => {
    await withServer(async (baseUrl) => {
      const cases = [
        '?hub.mode=subscribe&hub.verify_token=wrong-token&hub.challenge=123',
        '?hub.mode=unsubscribe&hub.verify_token=test-verify-token-12345&hub.challenge=123',
        '?hub.mode=subscribe&hub.challenge=123',
        '?hub.mode=subscribe&hub.verify_token=test-verify-token-12345',
        '?hub.mode=subscribe&hub.verify_token=test-verify-token-12345&hub.verify_token=extra&hub.challenge=123',
        '',
      ];

      for (const query of cases) {
        const response = await fetch(`${baseUrl}${WEBHOOK_PATH}${query}`);
        assert.equal(response.status, 403, `Expected 403 for query "${query}"`);
      }

      // Missing configured server token also fails closed with 403.
      process.env.WHATSAPP_VERIFY_TOKEN = '';
      const response = await fetch(
        `${baseUrl}${WEBHOOK_PATH}?hub.mode=subscribe&hub.verify_token=&hub.challenge=123`
      );
      assert.equal(response.status, 403);
    });
  });

  test('POST rejects missing, malformed, and invalid X-Hub-Signature-256 headers', async () => {
    await withServer(async (baseUrl) => {
      const rawBody = JSON.stringify(makeMessagePayload());

      const missing = await fetch(`${baseUrl}${WEBHOOK_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: rawBody,
      });
      assert.equal(missing.status, 401);

      const badFormat = await fetch(`${baseUrl}${WEBHOOK_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': 'md5=abcdef',
        },
        body: rawBody,
      });
      assert.equal(badFormat.status, 401);

      const wrongSecret = await fetch(`${baseUrl}${WEBHOOK_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signPayload(rawBody, 'different-secret'),
        },
        body: rawBody,
      });
      assert.equal(wrongSecret.status, 401);

      // Tampering with whitespace after signing must fail raw-body verification.
      const originalRaw = '{"object":"whatsapp_business_account","entry":[]}';
      const tamperedRaw = '{ "object": "whatsapp_business_account", "entry": [] }';
      const tampered = await fetch(`${baseUrl}${WEBHOOK_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signPayload(originalRaw),
        },
        body: tamperedRaw,
      });
      assert.equal(tampered.status, 401);
    });
  });

  test('POST fails closed with 500 when WHATSAPP_APP_SECRET is missing', async () => {
    process.env.WHATSAPP_APP_SECRET = '';

    await withServer(async (baseUrl) => {
      const rawBody = JSON.stringify(makeStatusPayload());
      const response = await fetch(`${baseUrl}${WEBHOOK_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signPayload(rawBody, 'some-secret'),
        },
        body: rawBody,
      });
      assert.equal(response.status, 500);
    });
  });

  test('POST checks signature before parsing malformed JSON', async () => {
    await withServer(async (baseUrl) => {
      const badJson = '{not-valid-json';

      const badSigRes = await fetch(`${baseUrl}${WEBHOOK_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signPayload(badJson, 'wrong-secret'),
        },
        body: badJson,
      });
      assert.equal(badSigRes.status, 401);

      const goodSigRes = await fetch(`${baseUrl}${WEBHOOK_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signPayload(badJson),
        },
        body: badJson,
      });
      assert.equal(goodSigRes.status, 400);
    });
  });

  test('POST accepts valid signed message and status webhooks without JWT auth', async () => {
    await withServer(async (baseUrl) => {
      const msgRaw = JSON.stringify(makeMessagePayload({ messageId: 'wamid.msg.100' }));
      const msgRes = await fetch(`${baseUrl}${WEBHOOK_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'X-Hub-Signature-256': signPayload(msgRaw),
        },
        body: msgRaw,
      });
      assert.equal(msgRes.status, 200);
      assert.deepEqual(await msgRes.json(), { success: true, received: true });

      const statusRaw = JSON.stringify(
        makeStatusPayload({
          messageId: 'wamid.otp.200',
          status: 'failed',
          errors: [{ code: 131026, title: 'Message undeliverable' }],
        })
      );
      const statusRes = await fetch(`${baseUrl}${WEBHOOK_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': signPayload(statusRaw),
        },
        body: statusRaw,
      });
      assert.equal(statusRes.status, 200);
      assert.deepEqual(await statusRes.json(), { success: true, received: true });

      await flushImmediate();
    });
  });

  test('prevents duplicate event processing while allowing distinct statuses for the same message', async () => {
    const handledMessages = [];
    const handledStatuses = [];
    const handlers = {
      onMessage: async (event) => handledMessages.push(event),
      onStatus: async (event) => handledStatuses.push(event),
    };

    const msgPayload = makeMessagePayload({ messageId: 'wamid.dup.1' });
    const firstMsg = await webhookService.processWebhookPayload(msgPayload, handlers);
    const secondMsg = await webhookService.processWebhookPayload(msgPayload, handlers);

    assert.equal(firstMsg.processed, 1);
    assert.equal(firstMsg.duplicates, 0);
    assert.equal(secondMsg.processed, 0);
    assert.equal(secondMsg.duplicates, 1);
    assert.equal(handledMessages.length, 1);

    const sentPayload = makeStatusPayload({
      messageId: 'wamid.otp.status.1',
      status: 'sent',
      timestamp: '1735460100',
    });
    const deliveredPayload = makeStatusPayload({
      messageId: 'wamid.otp.status.1',
      status: 'delivered',
      timestamp: '1735460105',
    });

    const sent1 = await webhookService.processWebhookPayload(sentPayload, handlers);
    const sent2 = await webhookService.processWebhookPayload(sentPayload, handlers);
    const delivered = await webhookService.processWebhookPayload(deliveredPayload, handlers);

    assert.equal(sent1.processed, 1);
    assert.equal(sent2.duplicates, 1);
    assert.equal(delivered.processed, 1);
    assert.deepEqual(
      handledStatuses.map((s) => s.status),
      ['sent', 'delivered']
    );
  });

  test('MongoDB duplicate key error (11000) prevents cross-worker duplicate processing', async () => {
    const mongoose = require('mongoose');
    const originalReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    const originalCreate = WhatsAppWebhookEvent.create;

    Object.defineProperty(mongoose.connection, 'readyState', {
      value: 1,
      configurable: true,
    });
    WhatsAppWebhookEvent.create = async () => {
      const err = new Error('E11000 duplicate key');
      err.code = 11000;
      throw err;
    };

    try {
      const payload = makeStatusPayload({ messageId: 'wamid.cluster.1', status: 'read' });
      const result = await webhookService.processWebhookPayload(payload);
      assert.equal(result.processed, 0);
      assert.equal(result.duplicates, 1);
    } finally {
      WhatsAppWebhookEvent.create = originalCreate;
      if (originalReadyState) {
        Object.defineProperty(mongoose.connection, 'readyState', originalReadyState);
      } else {
        delete mongoose.connection.readyState;
      }
    }
  });

  test('never logs OTPs, message text, phone numbers, profile names, or secrets', async () => {
    const loggedEntries = [];
    const originals = {
      info: logger.info,
      warn: logger.warn,
      error: logger.error,
      debug: logger.debug,
    };

    for (const level of ['info', 'warn', 'error', 'debug']) {
      logger[level] = (...args) => {
        loggedEntries.push(JSON.stringify(args));
      };
    }

    try {
      const otpCode = '739184';
      const phone = '919876543210';
      const payload = makeMessagePayload({
        messageId: 'wamid.privacy.1',
        text: `Your login code is ${otpCode}`,
        from: phone,
      });
      await webhookService.processWebhookPayload(payload);

      await withServer(async (baseUrl) => {
        await fetch(
          `${baseUrl}${WEBHOOK_PATH}?hub.mode=subscribe` +
            `&hub.verify_token=${encodeURIComponent(process.env.WHATSAPP_VERIFY_TOKEN)}` +
            `&hub.challenge=99887766`
        );
      });

      const combined = loggedEntries.join('\n');
      assert.equal(combined.includes(otpCode), false, 'OTP must never appear in logs');
      assert.equal(combined.includes(phone), false, 'Phone number must never appear in logs');
      assert.equal(
        combined.includes('Sensitive Customer Name'),
        false,
        'Profile name must never appear in logs'
      );
      assert.equal(
        combined.includes(process.env.WHATSAPP_VERIFY_TOKEN),
        false,
        'Verify token must never appear in logs'
      );
      assert.equal(
        combined.includes(process.env.WHATSAPP_APP_SECRET),
        false,
        'App secret must never appear in logs'
      );
      assert.equal(
        combined.includes(process.env.WHATSAPP_ACCESS_TOKEN),
        false,
        'Access token must never appear in logs'
      );
    } finally {
      Object.assign(logger, originals);
    }
  });

  test('existing JSON API routes continue to parse JSON normally', async () => {
    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/v1/auth/refresh-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      // Expect normal Zod validation 400 envelope (proves express.json + routes still work).
      assert.equal(response.status, 400);
      const body = await response.json();
      assert.equal(body.success, false);
    });
  });
});
