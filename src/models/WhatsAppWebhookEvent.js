'use strict';

const mongoose = require('mongoose');

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days (matches Meta retry window)

/**
 * Processed Meta WhatsApp Cloud API webhook events.
 *
 * Used strictly for idempotency / duplicate-delivery prevention across PM2
 * restarts and worker processes. Intentionally stores NO customer phone
 * numbers, message bodies, OTP codes, profile names, or tokens.
 */
const whatsappWebhookEventSchema = new mongoose.Schema(
  {
    eventKey: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      maxlength: 300,
    },
    eventType: {
      type: String,
      enum: ['message', 'status'],
      required: true,
    },
    messageId: {
      type: String,
      trim: true,
      maxlength: 200,
      default: null,
    },
    messageType: {
      type: String,
      trim: true,
      maxlength: 60,
      default: null,
    },
    status: {
      type: String,
      trim: true,
      maxlength: 40,
      default: null,
    },
    phoneNumberId: {
      type: String,
      trim: true,
      maxlength: 80,
      default: null,
    },
    pricingCategory: {
      type: String,
      trim: true,
      maxlength: 60,
      default: null,
    },
    errorCodes: {
      type: [
        {
          _id: false,
          code: { type: Number, default: null },
          title: { type: String, trim: true, maxlength: 160, default: null },
        },
      ],
      default: undefined,
    },
    eventTimestamp: {
      type: Date,
      default: null,
    },
    expiresAt: {
      type: Date,
      required: true,
      default: () => new Date(Date.now() + DEFAULT_TTL_MS),
    },
  },
  { timestamps: true }
);

// Mongo automatically removes expired idempotency records after Meta's retry window.
whatsappWebhookEventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
whatsappWebhookEventSchema.index({ messageId: 1, createdAt: -1 });

module.exports = mongoose.model('WhatsAppWebhookEvent', whatsappWebhookEventSchema);
