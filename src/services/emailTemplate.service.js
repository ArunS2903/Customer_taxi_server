'use strict';

const { env } = require('../config/env');

/**
 * The HTML wrapper every outbound email shares.
 *
 * Written as inline-styled tables rather than a stylesheet because that is the
 * only thing Gmail, Outlook and the iOS client all render the same way: Gmail
 * strips <style> blocks in the web client, and Outlook's Word engine ignores
 * most of what survives. The same constraint rules out flexbox, CSS gradients
 * on text, and web fonts.
 *
 * The brand gradient from the PP Track logo - orange through red and
 * pink into purple - is applied with `background-image` and backed by a solid
 * `background-color`, so a client that drops the gradient still shows the
 * right brand colour behind white text instead of white-on-white.
 */

const BRAND = {
  orange: '#fd6a3e',
  red: '#fa1f32',
  pink: '#f33685',
  magenta: '#e63199',
  purple: '#9b3dbb',
  // The solid fallback. Mid-ramp, and dark enough to carry white text.
  solid: '#d8102b',
  ink: '#14181f',
  body: '#3f4654',
  muted: '#6b7488',
  border: '#e6e8ee',
  surface: '#ffffff',
  page: '#f5f6f9',
};

const GRADIENT = `linear-gradient(135deg, ${BRAND.orange} 0%, ${BRAND.red} 28%, ${BRAND.pink} 58%, ${BRAND.magenta} 78%, ${BRAND.purple} 100%)`;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Wraps body HTML in the branded shell.
 *
 * `preheader` is the grey line an inbox shows beside the subject. It is hidden
 * in the message itself by a zero-height span - without one, clients lift the
 * first words of the body instead, which for an OTP mail means the inbox list
 * displays the code.
 */
function shell({ title, preheader, bodyHtml }) {
  const appName = escapeHtml(env.brand.appName);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background-color:${BRAND.page};">
<span style="display:none !important;visibility:hidden;opacity:0;height:0;width:0;overflow:hidden;mso-hide:all;">${escapeHtml(preheader || '')}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:${BRAND.page};padding:24px 12px;">
  <tr>
    <td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background-color:${BRAND.surface};border-radius:16px;overflow:hidden;border:1px solid ${BRAND.border};">
        <tr>
          <td style="background-color:${BRAND.solid};background-image:${GRADIENT};padding:28px 32px;">
            <div style="font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:19px;line-height:1.2;font-weight:700;color:#ffffff;letter-spacing:0.4px;">${appName}</div>
            <div style="font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:12.5px;line-height:1.4;color:#ffffff;opacity:0.9;padding-top:4px;">Travel &amp; cab booking</div>
          </td>
        </tr>
        <tr>
          <td style="padding:30px 32px 32px 32px;font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:${BRAND.body};font-size:15px;line-height:1.6;">
${bodyHtml}
          </td>
        </tr>
        <tr>
          <td style="padding:18px 32px 24px 32px;border-top:1px solid ${BRAND.border};font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:12px;line-height:1.5;color:${BRAND.muted};">
            This is an automated message from ${appName}. Please do not reply to it.
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}

/**
 * The one-time code email.
 *
 * The code is rendered as large, letter-spaced text rather than an image, so
 * it is selectable and copyable - a code a customer cannot copy is a code they
 * will mistype.
 */
function otpEmail({ code, purpose, minutes, maskedIdentifier }) {
  const titles = {
    login: 'Your sign-in code',
    register: 'Confirm your mobile number',
    reset_password: 'Your password reset code',
    verify_email: 'Verify your email address',
    verify_phone: 'Confirm your mobile number',
    signup_verify: 'Verify your admin account',
    password_reset: 'Your password reset code',
  };

  const leads = {
    login: maskedIdentifier
      ? `Use this code to sign in to ${escapeHtml(env.brand.appName)} with mobile number ${escapeHtml(maskedIdentifier)}.`
      : `Use this code to sign in to ${escapeHtml(env.brand.appName)}.`,
    register: 'Use this code to finish creating your account.',
    reset_password: 'Use this code to set a new password.',
    verify_email: 'Use this code to confirm this email address.',
    verify_phone: 'Use this code to confirm your mobile number.',
    signup_verify: 'Use this code to finish creating your admin account.',
    password_reset: 'Use this code to set a new password.',
  };

  const title = titles[purpose] || 'Your verification code';
  const lead = leads[purpose] || 'Use this code to continue.';

  const bodyHtml = `
            <div style="font-size:20px;font-weight:700;color:${BRAND.ink};padding-bottom:10px;">${escapeHtml(title)}</div>
            <div style="padding-bottom:22px;">${lead}</div>
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
              <tr>
                <td align="center" style="background-color:#fff4f5;border:1px solid #fbd3d9;border-radius:12px;padding:20px 12px;">
                  <div style="font-family:Consolas,Menlo,Courier New,monospace;font-size:34px;line-height:1.1;font-weight:700;letter-spacing:9px;color:${BRAND.solid};">${escapeHtml(code)}</div>
                </td>
              </tr>
            </table>
            <div style="padding-top:18px;">This code expires in <strong>${minutes} minute${minutes === 1 ? '' : 's'}</strong> and can be used once.</div>
            <div style="padding-top:14px;color:${BRAND.muted};font-size:13px;">
              ${escapeHtml(env.brand.appName)} will never ask you for this code by phone, SMS or email.
              If you did not request it, you can ignore this message and nothing will change.
            </div>`;

  return {
    /**
     * Brand first, code second.
     *
     * A subject that opens with a bare six-digit number is one of the oldest
     * phishing shapes there is, and Gmail scores it accordingly - which is how
     * a code nobody can read ends up in Spam. Leading with the sender's own
     * name says who it is from before it says anything else, and the code is
     * still early enough to be readable in a phone's notification preview,
     * which is the whole point of putting it in the subject at all.
     */
    subject: `${env.brand.appName}: ${code} is your ${codeNoun(purpose)}`,
    html: shell({ title, preheader: `${title} - expires in ${minutes} minutes.`, bodyHtml }),
  };
}

/** The plain-text fallback, and what the mock provider logs. */
/** "sign-in code" / "password reset code" / "verification code". */
function codeNoun(purpose) {
  if (purpose === 'reset_password' || purpose === 'password_reset') return 'password reset code';
  if (purpose === 'login') return 'sign-in code';
  return 'verification code';
}

function otpText({ code, purpose, minutes }) {
  const what = codeNoun(purpose);

  return (
    `${code} is your ${env.brand.appName} ${what}. ` +
    `It expires in ${minutes} minute${minutes === 1 ? '' : 's'} and can be used once. ` +
    'Do not share it with anyone.'
  );
}

/** A generic notice email, used for admin invitations and account events. */
function noticeEmail({ title, preheader, paragraphs = [], callout, actionLabel, actionUrl }) {
  const body = [
    `<div style="font-size:20px;font-weight:700;color:${BRAND.ink};padding-bottom:12px;">${escapeHtml(title)}</div>`,
    ...paragraphs.map((p) => `<div style="padding-bottom:14px;">${escapeHtml(p)}</div>`),
    callout
      ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr>` +
        `<td style="background-color:#fff4f5;border:1px solid #fbd3d9;border-radius:12px;padding:16px 18px;color:${BRAND.ink};font-size:14px;">${escapeHtml(callout)}</td>` +
        `</tr></table>`
      : '',
    actionLabel && actionUrl
      ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="padding-top:22px;"><tr>` +
        `<td style="background-color:${BRAND.solid};background-image:${GRADIENT};border-radius:10px;">` +
        `<a href="${escapeHtml(actionUrl)}" style="display:inline-block;padding:13px 26px;font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;">${escapeHtml(actionLabel)}</a>` +
        `</td></tr></table>`
      : '',
  ].join('\n');

  return shell({ title, preheader: preheader || title, bodyHtml: body });
}

module.exports = { otpEmail, otpText, noticeEmail, shell, escapeHtml, BRAND, GRADIENT };
