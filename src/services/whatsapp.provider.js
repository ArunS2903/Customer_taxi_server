'use strict';

const { env } = require('../config/env');
const logger = require('../config/logger');

async function sendViaMock({ to, code }) {
  logger.warn(`[MOCK WHATSAPP] to: ${to}; OTP: ${code}`);
  return { mocked: true };
}

async function sendViaCloud({ to, code }) {
  const { accessToken, phoneNumberId, apiVersion, otpTemplate, otpLanguage } = env.whatsapp;
  if (!accessToken || !phoneNumberId) {
    throw new Error(
      'WHATSAPP_PROVIDER=cloud requires WHATSAPP_TOKEN and WHATSAPP_PHONE_NUMBER_ID.'
    );
  }
  if (!/^v\d+\.\d+$/.test(apiVersion)) {
    throw new Error('WHATSAPP_API_VERSION must have the form vNN.N.');
  }
  if (!/^\+[1-9]\d{7,14}$/.test(String(to))) {
    throw new Error('WhatsApp OTP destination must be an E.164 phone number.');
  }

  const response = await fetch(
    `https://graph.facebook.com/${apiVersion}/${encodeURIComponent(phoneNumberId)}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: String(to).slice(1),
        type: 'template',
        template: {
          name: otpTemplate,
          language: { code: otpLanguage },
          components: [
            {
              type: 'body',
              parameters: [{ type: 'text', text: String(code) }],
            },
            {
              type: 'button',
              sub_type: 'url',
              index: '0',
              parameters: [{ type: 'text', text: String(code) }],
            },
          ],
        },
      }),
      signal: AbortSignal.timeout(10000),
    }
  );

  const payload = await response.json().catch(() => ({}));
 if (!response.ok) {
  const error = payload?.error || {};

  logger.error('WhatsApp Cloud API error', {
    httpStatus: response.status,
    errorCode: error.code,
    errorSubcode: error.error_subcode,
    errorMessage: error.message,
    errorDetails: error.error_data?.details,
    fbtraceId: error.fbtrace_id,
  });

  throw new Error(
    `WhatsApp Cloud API rejected the message (HTTP ${response.status}, error ${error.code || 'unknown'}).`
  );
}

  return {
    mocked: false,
    providerMessageId: payload?.messages?.[0]?.id,
  };
}

async function sendWhatsApp({ to, code }) {
  switch (env.whatsapp.provider) {
    case 'cloud':
      return sendViaCloud({ to, code });
    case 'mock':
      return sendViaMock({ to, code });
    default:
      throw new Error(
        `Unknown WHATSAPP_PROVIDER "${env.whatsapp.provider}". Use "mock" or "cloud".`
      );
  }
}

module.exports = { sendWhatsApp };
