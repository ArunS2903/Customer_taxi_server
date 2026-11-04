'use strict';

/**
 * Creates (or repairs) the first super_admin from the environment, so a fresh
 * install has a way in without an open sign-up endpoint.
 *
 *   npm run seed:admin                 create or update the seed super_admin
 *   npm run seed:admin -- --reset-password   also reset the password to SEED_ADMIN_PASSWORD
 *
 * Reads SEED_ADMIN_EMAIL, SEED_ADMIN_USERNAME, SEED_ADMIN_PASSWORD and the
 * optional SEED_ADMIN_NAME. Idempotent: running it twice promotes and unlocks
 * the same account rather than creating a second one.
 *
 * The password is NOT overwritten on a re-run unless --reset-password is
 * passed, so re-seeding after the operator has changed their own password does
 * not silently put it back to whatever is in .env.
 */

const mongoose = require('mongoose');
const { env, assertRequiredConfig } = require('../config/env');
const logger = require('../config/logger');
const Admin = require('../models/Admin');
const { hashPassword } = require('../utils/password');
const { checkAdminPassword } = require('../utils/adminPasswordPolicy');
const { ADMIN_ROLE, ADMIN_STATUS } = require('../constants/admin');

const RESET_PASSWORD = process.argv.includes('--reset-password');

function requireSeedConfig() {
  const { email, username, password } = env.admin.seed;
  const missing = [];
  if (!email) missing.push('SEED_ADMIN_EMAIL');
  if (!username) missing.push('SEED_ADMIN_USERNAME');
  if (!password) missing.push('SEED_ADMIN_PASSWORD');

  if (missing.length) {
    throw new Error(
      `Missing required environment variables: ${missing.join(', ')}. ` +
        'Set them in backend/.env before running npm run seed:admin.'
    );
  }

  const check = checkAdminPassword(password);
  if (!check.valid) {
    throw new Error(
      'SEED_ADMIN_PASSWORD does not meet the admin password policy ' +
        '(at least 8 characters and at least one special character).'
    );
  }
}

async function seedSuperAdmin() {
  const { email, username, password, name } = env.admin.seed;

  const existing = await Admin.findOne({ $or: [{ email }, { username }] });

  if (existing) {
    // A username collision with a *different* account is a configuration
    // mistake worth stopping for, rather than quietly renaming someone.
    if (existing.email !== email) {
      throw new Error(
        `SEED_ADMIN_USERNAME "${username}" is already used by ${existing.email}. ` +
          'Pick a different username, or set SEED_ADMIN_EMAIL to that address.'
      );
    }

    const before = {
      role: existing.role,
      status: existing.status,
      isEmailVerified: existing.isEmailVerified,
    };

    existing.name = name || existing.name;
    existing.username = username;
    existing.role = ADMIN_ROLE.SUPER_ADMIN;
    existing.status = ADMIN_STATUS.ACTIVE;
    existing.isEmailVerified = true;
    // Seeding is also the documented way out of a lockout.
    existing.failedLoginAttempts = 0;
    existing.lockUntil = null;
    if (!existing.approvedAt) existing.approvedAt = new Date();

    if (RESET_PASSWORD) {
      existing.passwordHash = await hashPassword(password);
      // Ends any live session and retires issued access tokens.
      existing.tokenVersion = (existing.tokenVersion || 0) + 1;
      existing.refreshTokenHash = null;
    }

    await existing.save();

    logger.info(`Updated super_admin ${existing.username} <${existing.email}>`);
    logger.info(
      `  role ${before.role} -> ${existing.role}, status ${before.status} -> ${existing.status}, verified ${before.isEmailVerified} -> true`
    );
    if (RESET_PASSWORD) {
      logger.info('  password reset to SEED_ADMIN_PASSWORD, existing sessions ended');
    } else {
      logger.info('  password left unchanged (pass --reset-password to overwrite it)');
    }

    return existing;
  }

  const admin = await Admin.create({
    name: name || 'Super Admin',
    username,
    email,
    passwordHash: await hashPassword(password),
    role: ADMIN_ROLE.SUPER_ADMIN,
    status: ADMIN_STATUS.ACTIVE,
    isEmailVerified: true,
    approvedAt: new Date(),
  });

  logger.info(`Created super_admin ${admin.username} <${admin.email}>`);
  return admin;
}

async function run() {
  assertRequiredConfig();
  requireSeedConfig();

  await mongoose.connect(env.mongoUri);
  logger.info(`Connected to ${mongoose.connection.name}`);

  try {
    await seedSuperAdmin();

    const counts = await Admin.aggregate([
      { $group: { _id: '$status', count: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]);

    logger.info('Admin accounts by status:');
    for (const row of counts) {
      logger.info(`  ${row._id}: ${row.count}`);
    }

    if (!env.admin.allowedEmails.length) {
      logger.warn(
        'ADMIN_ALLOWED_EMAILS is empty, so the sign-up page is closed. ' +
          'That is a safe default - add addresses there only when you want colleagues to self-register.'
      );
    }

    logger.info('Done. Sign in at the admin panel with the username or email above.');
  } finally {
    await mongoose.disconnect();
  }
}

run().catch((err) => {
  logger.error(`seed:admin failed: ${err.message}`);
  process.exit(1);
});
