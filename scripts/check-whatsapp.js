'use strict';

/**
 * Checks a WhatsApp Cloud API setup before it is trusted with a sign-in.
 *
 * WhatsApp OTP fails in three places, and the error the customer sees is the
 * same unhelpful "we could not send the verification code" for all of them: the
 * token is wrong or expired, the phone number id belongs to a different
 * business, or the template is not approved in the language being asked for.
 * This separates the three, so a failure names itself.
 *
 *   node scripts/check-whatsapp.js                 # credentials and templates
 *   node scripts/check-whatsapp.js +919876543210   # also send a real code
 *
 * The send is real: it costs an authentication conversation and the handset
 * rings. Pass a number only when that is what you want.
 */

const { env } = require('../src/config/env');

const API = 'https://graph.facebook.com';

const ok = (msg) => console.log(`  OK    ${msg}`);
const bad = (msg) => console.log(`  FAIL  ${msg}`);
const note = (msg) => console.log(`        ${msg}`);

async function graph(path, params = {}) {
  const url = new URL(`${API}/${env.whatsapp.apiVersion}/${path}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${env.whatsapp.accessToken}` },
    signal: AbortSignal.timeout(15000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = payload?.error || {};
    const detail = error.error_data?.details ? ` - ${error.error_data.details}` : '';
    throw new Error(`HTTP ${response.status}, error ${error.code ?? '?'}: ${error.message || 'unknown'}${detail}`);
  }
  return payload;
}

/** Credentials present at all? Nothing below can work without these. */
function checkConfig() {
  console.log('\nConfiguration');
  let fatal = false;

  if (env.whatsapp.accessToken) {
    ok(`WHATSAPP_TOKEN is set (${env.whatsapp.accessToken.length} chars)`);
  } else {
    bad('WHATSAPP_TOKEN is empty');
    fatal = true;
  }

  if (env.whatsapp.phoneNumberId) {
    ok(`WHATSAPP_PHONE_NUMBER_ID = ${env.whatsapp.phoneNumberId}`);
  } else {
    bad('WHATSAPP_PHONE_NUMBER_ID is empty');
    fatal = true;
  }

  if (env.whatsapp.provider === 'cloud') {
    ok('WHATSAPP_PROVIDER = cloud');
  } else {
    bad(`WHATSAPP_PROVIDER = ${env.whatsapp.provider} - codes are logged, not sent`);
    note('Set WHATSAPP_PROVIDER=cloud once the checks below pass.');
  }

  const chain = env.otp.phoneDeliveryChain;
  if (chain.includes('whatsapp')) {
    ok(`OTP_PHONE_DELIVERY = ${chain.join(', then ')}`);
  } else {
    bad(`OTP_PHONE_DELIVERY = ${chain.join(',')} - no phone OTP will reach WhatsApp`);
    note('Set OTP_PHONE_DELIVERY=whatsapp,email to use WhatsApp with email behind it.');
  }

  return !fatal;
}

/** Does the token actually open this phone number id? */
async function checkPhoneNumber() {
  console.log('\nSender number');
  try {
    const info = await graph(env.whatsapp.phoneNumberId, {
      fields: 'display_phone_number,verified_name,quality_rating,code_verification_status',
    });
    ok(`${info.verified_name || '(no display name)'} - ${info.display_phone_number}`);
    note(`quality: ${info.quality_rating ?? 'unknown'}, verification: ${info.code_verification_status ?? 'unknown'}`);
    return true;
  } catch (err) {
    bad(err.message);
    note('A 190 means the token expired - the API Setup page token lasts 24 hours.');
    note('A 100 usually means the phone number id belongs to another business.');
    return false;
  }
}

/**
 * Is the configured template approved, in the configured language?
 *
 * Needs WHATSAPP_WABA_ID, because templates live on the business account
 * rather than on the number. Skipped rather than failed when it is absent:
 * the send below is the real test, this only explains it in advance.
 */
async function checkTemplate() {
  console.log('\nTemplate');
  const waba = (process.env.WHATSAPP_WABA_ID || '').trim();
  if (!waba) {
    note('WHATSAPP_WABA_ID not set - skipping. Find it in Meta Business Settings');
    note('under WhatsApp Accounts, then re-run to have the template checked too.');
    return null;
  }

  try {
    const { data = [] } = await graph(`${waba}/message_templates`, { limit: '200' });
    const named = data.filter((t) => t.name === env.whatsapp.otpTemplate);

    if (!named.length) {
      bad(`no template called "${env.whatsapp.otpTemplate}" on this business account`);
      note(`templates found: ${data.map((t) => t.name).join(', ') || '(none)'}`);
      return false;
    }

    const match = named.find((t) => t.language === env.whatsapp.otpLanguage);
    if (!match) {
      bad(
        `"${env.whatsapp.otpTemplate}" exists but not in ${env.whatsapp.otpLanguage} ` +
          `(found: ${named.map((t) => t.language).join(', ')})`
      );
      note('Set WHATSAPP_OTP_LANGUAGE to one of those, or add the language in WhatsApp Manager.');
      return false;
    }

    if (match.status !== 'APPROVED') {
      bad(`"${match.name}" (${match.language}) is ${match.status}`);
      if (match.rejected_reason) note(`reason: ${match.rejected_reason}`);
      return false;
    }

    ok(`"${match.name}" (${match.language}) is APPROVED, category ${match.category}`);

    if (match.category !== 'AUTHENTICATION') {
      bad(`category is ${match.category}, not AUTHENTICATION`);
      note('A marketing or utility template will not carry a copy-code button.');
      return false;
    }

    const buttons = (match.components || []).find((c) => c.type === 'BUTTONS');
    const hasOtpButton = (buttons?.buttons || []).some((b) => b.type === 'OTP' || b.type === 'URL');
    if (hasOtpButton) {
      ok('carries the copy-code button the sender fills in');
    } else {
      bad('no copy-code button - the send will be rejected with error 132000');
    }
    return hasOtpButton;
  } catch (err) {
    bad(err.message);
    return false;
  }
}

/** The only check that proves it end to end. Costs one conversation. */
async function sendTest(to) {
  console.log(`\nTest send to ${to}`);
  const code = String(Math.floor(100000 + Math.random() * 900000));

  // Goes through the app's own provider, so this tests the code path that
  // sign-in uses rather than a second one written to look like it.
  const original = env.whatsapp.provider;
  env.whatsapp.provider = 'cloud';
  try {
    const result = await require('../src/services/whatsapp.provider').sendWhatsApp({ to, code });
    ok(`accepted by Meta, message id ${result.providerMessageId}`);
    note(`the code sent was ${code} - it should appear on that handset now`);
    note('accepted is not delivered: a number with no WhatsApp account is accepted and dropped.');
    return true;
  } catch (err) {
    bad(err.message);
    note('131030: the recipient is not on your test-number allow list.');
    note('132001: the template name or language does not exist on this business account.');
    return false;
  } finally {
    env.whatsapp.provider = original;
  }
}

async function main() {
  const to = process.argv[2];
  console.log(`WhatsApp Cloud API check (Graph ${env.whatsapp.apiVersion})`);

  if (!checkConfig()) {
    console.log('\nFill the credentials in backend/.env first.\n');
    process.exitCode = 1;
    return;
  }

  const numberOk = await checkPhoneNumber();
  const templateOk = await checkTemplate();

  if (to) {
    if (!numberOk) {
      console.log('\nSkipping the test send: the sender number did not check out.\n');
      process.exitCode = 1;
      return;
    }
    const sent = await sendTest(to);
    process.exitCode = sent ? 0 : 1;
    console.log('');
    return;
  }

  console.log('\nPass a number in E.164 to send a real code, e.g.');
  console.log('  node scripts/check-whatsapp.js +919876543210\n');
  process.exitCode = numberOk && templateOk !== false ? 0 : 1;
}

main().catch((err) => {
  console.error(`\nUnexpected failure: ${err.message}\n`);
  process.exitCode = 1;
});
