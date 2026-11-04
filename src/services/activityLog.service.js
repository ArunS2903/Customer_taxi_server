'use strict';

const ActivityLog = require('../models/ActivityLog');
const AdminAuditLog = require('../models/AdminAuditLog');
const logger = require('../config/logger');
const { ACTIVITY_ACTION } = require('../constants/admin');

/**
 * Writes the two log collections behind the admin Activity Logs page.
 *
 * Every function here is best-effort and never throws: a log write must not be
 * able to fail a customer's booking or an admin's sign-in. Failures are logged
 * and swallowed, so call sites can `void record(...)` without a catch.
 *
 * Nothing sensitive is stored. `metadata` is passed through a redactor that
 * drops any key whose name looks like a secret, so a careless call site cannot
 * put a password, an OTP code or a token into the database.
 */

/** Key names that are never stored, whatever their value. */
const REDACTED_KEYS = [
  'password',
  'passwordhash',
  'confirmpassword',
  'newpassword',
  'currentpassword',
  'otp',
  'otphash',
  'code',
  'codehash',
  'token',
  'accesstoken',
  'refreshtoken',
  'verificationtoken',
  'devotp',
  'secret',
  'authorization',
  'cookie',
  'apikey',
];

function isRedactedKey(key) {
  const normalized = String(key).toLowerCase().replace(/[^a-z]/g, '');
  return REDACTED_KEYS.includes(normalized);
}

/**
 * Deep-copies `value`, dropping redacted keys and capping the shape so a large
 * object cannot bloat the collection. Depth and breadth limits also make this
 * safe against a cyclic input.
 */
function redact(value, depth = 0) {
  if (depth > 4) return '[truncated]';
  if (value === null || value === undefined) return null;

  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => redact(item, depth + 1));
  }

  if (value instanceof Date) return value;

  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value).slice(0, 30)) {
      if (isRedactedKey(key)) continue;
      out[key] = redact(item, depth + 1);
    }
    return out;
  }

  if (typeof value === 'string') {
    return value.length > 500 ? `${value.slice(0, 500)}...` : value;
  }

  return value;
}

/**
 * Best-effort platform label from a user agent. The Flutter client sends a Dio
 * agent string, so the mobile checks come first; anything unrecognised is
 * reported as 'unknown' rather than guessed.
 */
function detectPlatform(userAgent) {
  const ua = String(userAgent || '').toLowerCase();
  if (!ua) return 'unknown';
  if (ua.includes('dart') || ua.includes('flutter')) {
    if (ua.includes('ios') || ua.includes('darwin')) return 'ios';
    return 'android';
  }
  if (ua.includes('android')) return 'android';
  if (ua.includes('iphone') || ua.includes('ipad') || ua.includes('ios')) return 'ios';
  if (ua.includes('mozilla') || ua.includes('chrome') || ua.includes('safari')) return 'web';
  return 'unknown';
}

/** Pulls ip / userAgent off an Express request, trimmed to the stored length. */
function contextOf(req) {
  if (!req) return { ip: null, userAgent: null, platform: 'unknown' };
  const userAgent = String(req.headers?.['user-agent'] || '').slice(0, 300) || null;
  return {
    ip: req.ip || null,
    userAgent,
    platform: detectPlatform(userAgent),
  };
}

/**
 * Records one customer action.
 *
 * `customer` may be a full Mongoose document or a plain object with the same
 * fields; only the id, name, phone and email are read. Passing it is what lets
 * the log table render without a join, and keeps the row readable after the
 * account is deleted.
 */
async function record({ action, customer, req, metadata, platform } = {}) {
  try {
    if (!action) return null;

    const ctx = contextOf(req);

    return await ActivityLog.create({
      userId: customer?._id || customer?.id || null,
      customerName: customer?.fullName || null,
      customerPhone: customer?.phone || null,
      customerEmail: customer?.email || null,
      action,
      metadata: redact(metadata || {}),
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      // An explicit platform (the app tells us on login) beats sniffing.
      platform: platform || ctx.platform,
    });
  } catch (err) {
    logger.warn(`ActivityLog write failed for action "${action}": ${err.message}`);
    return null;
  }
}

/** Records one privileged admin action in the separate audit collection. */
async function recordAudit({
  action,
  admin,
  req,
  targetType,
  targetId,
  targetLabel,
  changes,
} = {}) {
  try {
    if (!action) return null;

    const ctx = contextOf(req);

    return await AdminAuditLog.create({
      adminId: admin?._id || admin?.id || null,
      adminName: admin?.name || null,
      adminUsername: admin?.username || null,
      adminRole: admin?.role || null,
      action,
      targetType: targetType || null,
      targetId: targetId ? String(targetId) : null,
      targetLabel: targetLabel || null,
      changes: redact(changes || {}),
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    });
  } catch (err) {
    logger.warn(`AdminAuditLog write failed for action "${action}": ${err.message}`);
    return null;
  }
}

module.exports = {
  record,
  recordAudit,
  detectPlatform,
  redact,
  contextOf,
  ACTIVITY_ACTION,
};
