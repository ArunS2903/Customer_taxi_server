'use strict';

const express = require('express');
const controller = require('../controllers/webhook.controller');
const { webhookLimiter } = require('../middleware/rateLimit');

const router = express.Router();

/**
 * Public Meta WhatsApp Cloud API webhook endpoints.
 * Intentionally NOT behind customer JWT authentication (`requireAuth`).
 * Security is enforced via `WHATSAPP_VERIFY_TOKEN` (GET) and
 * `X-Hub-Signature-256` HMAC-SHA256 verification (POST).
 */
router.get('/whatsapp', webhookLimiter, controller.verifyWhatsAppWebhook);
router.post('/whatsapp', webhookLimiter, controller.handleWhatsAppWebhook);

module.exports = router;
