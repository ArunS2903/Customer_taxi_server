'use strict';

const crypto = require('crypto');
const mongoose = require('mongoose');

const logger = require('../config/logger');
const WhatsAppWebhookEvent = require('../models/WhatsAppWebhookEvent');

const SIGNATURE_PREFIX = 'sha256=';
const SIGNATURE_HEX_PATTERN = /^sha256=[0-9a-f]{64}$/i;

// Fast in-process deduplication cache. Also acts as a fallback when MongoDB is
// unavailable (e.g. unit tests or brief DB interruptions). Bounded to avoid
// unbounded memory growth.
const MEMORY_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MEMORY_CACHE_MAX_SIZE = 10000;
const processedMemoryCache = new Map();

/** Constant-time equality comparison that never leaks input length. */
function safeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Verifies a Meta WhatsApp webhook GET subscription challenge.
 * Returns `{ verified: true, challenge }` or `{ verified: false, reason }`.
 */
function verifySubscription({ mode, verifyToken, challenge, expectedToken }) {
  if (typeof expectedToken !== 'string' || !expectedToken.trim()) {
    return { verified: false, reason: 'missing_configured_token' };
  }
  if (typeof mode !== 'string' || mode !== 'subscribe') {
    return { verified: false, reason: 'invalid_mode' };
  }
  if (typeof verifyToken !== 'string' || !verifyToken) {
    return { verified: false, reason: 'missing_verify_token' };
  }
  if (typeof challenge !== 'string' || !challenge) {
    return { verified: false, reason: 'missing_challenge' };
  }
  if (!safeEqualString(verifyToken, expectedToken)) {
    return { verified: false, reason: 'token_mismatch' };
  }
  return { verified: true, challenge };
}

/**
 * Validates the Meta `X-Hub-Signature-256` header against the raw request body
 * buffer using HMAC-SHA256 and `WHATSAPP_APP_SECRET`.
 */
function verifySignature({ rawBody, signatureHeader, appSecret }) {
  if (typeof appSecret !== 'string' || !appSecret.trim()) {
    return { valid: false, statusCode: 500, reason: 'missing_app_secret' };
  }
  if (!Buffer.isBuffer(rawBody)) {
    return { valid: false, statusCode: 401, reason: 'missing_raw_body' };
  }
  if (typeof signatureHeader !== 'string' || !SIGNATURE_HEX_PATTERN.test(signatureHeader)) {
    return { valid: false, statusCode: 401, reason: 'invalid_signature_format' };
  }

  const receivedHex = signatureHeader.slice(SIGNATURE_PREFIX.length);
  const expectedDigest = crypto.createHmac('sha256', appSecret).update(rawBody).digest();
  const receivedDigest = Buffer.from(receivedHex, 'hex');

  if (expectedDigest.length !== receivedDigest.length) {
    return { valid: false, statusCode: 401, reason: 'signature_mismatch' };
  }
  if (!crypto.timingSafeEqual(expectedDigest, receivedDigest)) {
    return { valid: false, statusCode: 401, reason: 'signature_mismatch' };
  }
  return { valid: true };
}

function parseMetaTimestamp(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date;
}

function sanitizeErrorCodes(errors) {
  if (!Array.isArray(errors) || !errors.length) return undefined;
  return errors.slice(0, 10).map((err) => ({
    code: Number.isFinite(Number(err?.code)) ? Number(err.code) : null,
    title: typeof err?.title === 'string' ? err.title.slice(0, 160) : null,
  }));
}

/**
 * Extracts normalized, non-sensitive event descriptors from a Meta WhatsApp
 * webhook payload. Intentionally discards message bodies, OTPs, phone numbers,
 * and customer profile names.
 */
function extractEvents(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return [];
  }
  if (payload.object !== 'whatsapp_business_account') {
    return [];
  }
  if (!Array.isArray(payload.entry)) {
    return [];
  }

  const events = [];

  for (const entry of payload.entry) {
    if (!Array.isArray(entry?.changes)) continue;

    for (const change of entry.changes) {
      if (change?.field !== 'messages') continue;
      const value = change?.value;
      if (!value || typeof value !== 'object') continue;

      const phoneNumberId =
        typeof value.metadata?.phone_number_id === 'string'
          ? value.metadata.phone_number_id
          : null;

      if (Array.isArray(value.messages)) {
        for (const msg of value.messages) {
          const messageId = typeof msg?.id === 'string' ? msg.id : null;
          if (!messageId) continue;

          events.push({
            eventKey: `message:${messageId}`,
            eventType: 'message',
            messageId,
            messageType: typeof msg?.type === 'string' ? msg.type : 'unknown',
            status: null,
            phoneNumberId,
            pricingCategory: null,
            errorCodes: undefined,
            eventTimestamp: parseMetaTimestamp(msg?.timestamp),
          });
        }
      }

      if (Array.isArray(value.statuses)) {
        for (const st of value.statuses) {
          const messageId = typeof st?.id === 'string' ? st.id : null;
          const status = typeof st?.status === 'string' ? st.status : null;
          if (!messageId || !status) continue;

          const ts = st?.timestamp !== undefined && st?.timestamp !== null ? String(st.timestamp) : '';
          events.push({
            eventKey: `status:${messageId}:${status}:${ts}`,
            eventType: 'status',
            messageId,
            messageType: null,
            status,
            phoneNumberId,
            pricingCategory:
              typeof st?.pricing?.category === 'string' ? st.pricing.category : null,
            errorCodes: status === 'failed' ? sanitizeErrorCodes(st?.errors) : undefined,
            eventTimestamp: parseMetaTimestamp(st?.timestamp),
          });
        }
      }
    }
  }

  return events;
}

function pruneMemoryCache(now) {
  for (const [key, expiresAt] of processedMemoryCache) {
    if (expiresAt <= now) processedMemoryCache.delete(key);
  }
  while (processedMemoryCache.size >= MEMORY_CACHE_MAX_SIZE) {
    const oldestKey = processedMemoryCache.keys().next().value;
    if (oldestKey === undefined) break;
    processedMemoryCache.delete(oldestKey);
  }
}

function markInMemory(eventKey, now = Date.now()) {
  const existing = processedMemoryCache.get(eventKey);
  if (existing && existing > now) {
    return false;
  }
  if (processedMemoryCache.size >= MEMORY_CACHE_MAX_SIZE) {
    pruneMemoryCache(now);
  }
  processedMemoryCache.set(eventKey, now + MEMORY_CACHE_TTL_MS);
  return true;
}

/**
 * Claims an event key so it is processed at most once.
 * Uses the in-memory cache first for speed, then persists to MongoDB when
 * connected so deduplication holds across PM2 restarts and cluster workers.
 */
async function claimEvent(event) {
  if (!markInMemory(event.eventKey)) {
    return false;
  }

  if (mongoose.connection.readyState === 1) {
    try {
      await WhatsAppWebhookEvent.create({
        eventKey: event.eventKey,
        eventType: event.eventType,
        messageId: event.messageId,
        messageType: event.messageType,
        status: event.status,
        phoneNumberId: event.phoneNumberId,
        pricingCategory: event.pricingCategory,
        errorCodes: event.errorCodes,
        eventTimestamp: event.eventTimestamp,
      });
    } catch (err) {
      if (err && err.code === 11000) {
        return false;
      }
      logger.warn('WhatsApp webhook dedup persistence failed; using in-memory guard.', {
        errorName: err?.name || 'Error',
      });
    }
  }

  return true;
}

function clearMemoryCache() {
  processedMemoryCache.clear();
}

function logEvent(event) {
  if (event.eventType === 'message') {
    logger.info('WhatsApp webhook message received', {
      messageId: event.messageId,
      type: event.messageType,
      phoneNumberId: event.phoneNumberId,
      timestamp: event.eventTimestamp ? event.eventTimestamp.toISOString() : null,
    });
    return;
  }

  if (event.status === 'failed') {
    logger.warn('WhatsApp message delivery failed', {
      messageId: event.messageId,
      status: event.status,
      phoneNumberId: event.phoneNumberId,
      pricingCategory: event.pricingCategory,
      errorCodes: event.errorCodes || [],
      timestamp: event.eventTimestamp ? event.eventTimestamp.toISOString() : null,
    });
    return;
  }

  logger.info('WhatsApp message status update', {
    messageId: event.messageId,
    status: event.status,
    phoneNumberId: event.phoneNumberId,
    pricingCategory: event.pricingCategory,
    timestamp: event.eventTimestamp ? event.eventTimestamp.toISOString() : null,
  });
}

/**
 * Processes a verified Meta WhatsApp webhook payload, skipping duplicates.
 * Never logs OTPs, message contents, phone numbers, or tokens.
 */
async function processWebhookPayload(payload, { onMessage, onStatus } = {}) {
  const events = extractEvents(payload);
  const summary = {
    total: events.length,
    processed: 0,
    duplicates: 0,
    messages: 0,
    statuses: 0,
  };

  if (!events.length) {
    logger.debug('WhatsApp webhook event ignored (no message or status updates).');
    return summary;
  }

  const configuredPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID || '';

  for (const event of events) {
    if (
      configuredPhoneId &&
      event.phoneNumberId &&
      event.phoneNumberId !== configuredPhoneId
    ) {
      logger.warn('WhatsApp webhook received event for unexpected phoneNumberId', {
        eventType: event.eventType,
        messageId: event.messageId,
      });
    }

    const claimed = await claimEvent(event);
    if (!claimed) {
      summary.duplicates += 1;
      logger.debug('WhatsApp webhook duplicate event skipped', {
        eventType: event.eventType,
        messageId: event.messageId,
      });
      continue;
    }

    logEvent(event);

    if (event.eventType === 'message') {
      summary.messages += 1;
      if (typeof onMessage === 'function') await onMessage(event);
    } else if (event.eventType === 'status') {
      summary.statuses += 1;
      if (typeof onStatus === 'function') await onStatus(event);
    }

    summary.processed += 1;
  }

  return summary;
}

module.exports = {
  safeEqualString,
  verifySubscription,
  verifySignature,
  extractEvents,
  claimEvent,
  clearMemoryCache,
  processWebhookPayload,
};
