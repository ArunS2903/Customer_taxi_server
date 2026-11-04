'use strict';

const ApiError = require('./ApiError');

/**
 * The admin password policy, expressed as data so the same rules can be shown
 * as a checklist in the UI and enforced on the server.
 *
 * `REQUIRED_RULES` are the ones that block a sign-up: at least 8 characters
 * and at least one special character. `STRENGTH_RULES` are the extras the
 * strength meter rewards (upper, lower, digit, 10+ characters) - they make a
 * password "strong" but are not refused if missing.
 *
 * admin-travels/src/lib/passwordPolicy.js mirrors this file. Change both.
 */

const SPECIAL_CHARACTERS = /[!@#$%^&*()\-_=+[\]{};:'",.<>/?\|`~]/;

const REQUIRED_RULES = [
  {
    id: 'length',
    label: 'At least 8 characters',
    test: (value) => typeof value === 'string' && value.length >= 8,
  },
  {
    id: 'special',
    label: 'At least one special character (! @ # $ % & *)',
    test: (value) => SPECIAL_CHARACTERS.test(String(value || '')),
  },
];

const STRENGTH_RULES = [
  {
    id: 'uppercase',
    label: 'An uppercase letter',
    test: (value) => /[A-Z]/.test(String(value || '')),
  },
  {
    id: 'lowercase',
    label: 'A lowercase letter',
    test: (value) => /[a-z]/.test(String(value || '')),
  },
  {
    id: 'number',
    label: 'A number',
    test: (value) => /\d/.test(String(value || '')),
  },
  {
    id: 'long',
    label: '10 characters or more',
    test: (value) => typeof value === 'string' && value.length >= 10,
  },
];

const MAX_LENGTH = 128;

/** `{ valid, failed: [ruleId], passed: [ruleId], score, label }`. */
function checkAdminPassword(password) {
  const value = typeof password === 'string' ? password : '';

  const failed = REQUIRED_RULES.filter((rule) => !rule.test(value)).map((rule) => rule.id);
  const bonus = STRENGTH_RULES.filter((rule) => rule.test(value)).map((rule) => rule.id);

  // 0-4. Required rules carry the first two points; the extras the rest.
  const required = REQUIRED_RULES.length - failed.length;
  const score = value.length === 0 ? 0 : Math.min(4, required + Math.ceil(bonus.length / 2));
  const labels = ['Very weak', 'Weak', 'Fair', 'Good', 'Strong'];

  return {
    valid: failed.length === 0 && value.length <= MAX_LENGTH,
    failed,
    passed: [...REQUIRED_RULES.map((r) => r.id).filter((id) => !failed.includes(id)), ...bonus],
    score,
    label: labels[score],
  };
}

/** Throws a 400 with the first unmet rule, for use in a controller. */
function assertAdminPassword(password) {
  if (typeof password === 'string' && password.length > MAX_LENGTH) {
    throw ApiError.badRequest(
      `Password must be ${MAX_LENGTH} characters or fewer.`,
      'WEAK_PASSWORD'
    );
  }

  const result = checkAdminPassword(password);
  if (result.valid) return;

  const firstFailed = REQUIRED_RULES.find((rule) => rule.id === result.failed[0]);
  throw ApiError.badRequest(
    firstFailed ? `Password needs: ${firstFailed.label.toLowerCase()}.` : 'That password is too weak.',
    'WEAK_PASSWORD',
    { failed: result.failed }
  );
}

/** The rule list the frontend renders as a checklist, without the functions. */
function describeRules() {
  return {
    required: REQUIRED_RULES.map(({ id, label }) => ({ id, label })),
    strength: STRENGTH_RULES.map(({ id, label }) => ({ id, label })),
    maxLength: MAX_LENGTH,
  };
}

module.exports = {
  REQUIRED_RULES,
  STRENGTH_RULES,
  MAX_LENGTH,
  checkAdminPassword,
  assertAdminPassword,
  describeRules,
};
