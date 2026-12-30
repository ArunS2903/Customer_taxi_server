'use strict';

const logger = require('../config/logger');
const webhookService = require('../services/whatsappWebhook.service');

/**
 * GET /api/v1/webhooks/whatsapp
 *
 * Meta Cloud API webhook verification handshake.
 * Returns the original `hub.challenge` as plain text (HTTP 200) only when
 * `hub.mode` is `subscribe` and `hub.verify_token` matches
 * `process.env.WHATSAPP_VERIFY_TOKEN`.
 */
function verifyWhatsAppWebhook(req, res) {
  const mode = req.query['hub.mode'];
  const verifyToken = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  const result = webhookService.verifySubscription({
    mode,
    verifyToken,
    challenge,
    expectedToken: process.env.WHATSAPP_VERIFY_TOKEN || '',
  });

  if (!result.verified) {
    logger.warn('WhatsApp webhook verification failed', { reason: result.reason });
    return res.status(403).type('text/plain').send('Forbidden');
  }

  logger.info('WhatsApp webhook verification succeeded.');
  return res.status(200).type('text/plain').send(result.challenge);
}

/**
 * POST /api/v1/webhooks/whatsapp
 *
 * Receives Meta WhatsApp Cloud API message and delivery status events.
 * Verifies `X-Hub-Signature-256` against the exact raw request body before
 * parsing JSON, acknowledges valid requests promptly with HTTP 200, and
 * processes events asynchronously with duplicate prevention.
 */
function handleWhatsAppWebhook(req, res) {
  const rawBody = Buffer.isBuffer(req.rawBody)
    ? req.rawBody
    : Buffer.isBuffer(req.body)
      ? req.body
      : null;

  const signatureCheck = webhookService.verifySignature({
    rawBody,
    signatureHeader: req.get('X-Hub-Signature-256'),
    appSecret: process.env.WHATSAPP_APP_SECRET || '',
  });

  if (!signatureCheck.valid) {
    if (signatureCheck.statusCode >= 500) {
      logger.error('WhatsApp webhook rejected: WHATSAPP_APP_SECRET is not configured.');
      return res.status(500).json({
        success: false,
        message: 'Webhook signature verification is not configured.',
        code: 'WEBHOOK_NOT_CONFIGURED',
      });
    }

    logger.warn('WhatsApp webhook signature validation failed', {
      reason: signatureCheck.reason,
    });
    return res.status(401).json({
      success: false,
      message: 'Invalid webhook signature.',
      code: 'INVALID_WEBHOOK_SIGNATURE',
    });
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    logger.warn('WhatsApp webhook rejected: malformed JSON body.');
    return res.status(400).json({
      success: false,
      message: 'Request body is not valid JSON.',
      code: 'MALFORMED_JSON',
    });
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    logger.warn('WhatsApp webhook rejected: JSON body is not an object.');
    return res.status(400).json({
      success: false,
      message: 'Webhook payload must be a JSON object.',
      code: 'INVALID_WEBHOOK_PAYLOAD',
    });
  }

  // Acknowledge promptly so Meta does not time out or retry unnecessarily.
  res.status(200).json({ success: true, received: true });

  setImmediate(() => {
    webhookService.processWebhookPayload(payload).catch((err) => {
      logger.error('WhatsApp webhook background processing failed', {
        errorName: err?.name || 'Error',
      });
    });
  });
}

module.exports = {
  verifyWhatsAppWebhook,
  handleWhatsAppWebhook,
};
