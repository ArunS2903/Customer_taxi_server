'use strict';

const crypto = require('crypto');
const net = require('net');
const tls = require('tls');
const { env } = require('../config/env');
const logger = require('../config/logger');

/**
 * Email delivery. Same shape as the SMS provider: a console mock for
 * development and a real SMTP transport for deployment.
 *
 * The SMTP path speaks just enough of the protocol to send one message, which
 * avoids adding nodemailer for a handful of calls. It does the four things
 * that actually matter for deliverability from Gmail:
 *
 *   - AUTH PLAIN over STARTTLS (587) or implicit TLS (465)
 *   - a `From` carrying the brand display name, so the customer's inbox shows
 *     "PP Travels Service" rather than a bare address
 *   - multipart/alternative, so a branded HTML message degrades to plain text
 *   - base64 transfer encoding, which sidesteps line-length limits and
 *     dot-stuffing rather than patching around them
 *
 * Gmail note: the envelope sender must be the authenticated account (or one of
 * its verified aliases). If EMAIL_FROM names a different address Gmail rewrites
 * it silently, so this module uses SMTP_USER as the address and keeps only the
 * display name. See `resolveFrom`.
 */

/** Splits `Name <addr@host>` into its parts; either half may be missing. */
function parseAddress(value) {
  const raw = String(value || '').trim();
  const angled = /^(.*?)\s*<([^>]+)>\s*$/.exec(raw);
  if (angled) {
    return {
      name: angled[1].replace(/^"|"$/g, '').trim(),
      address: angled[2].trim(),
    };
  }
  return raw.includes('@') ? { name: '', address: raw } : { name: raw, address: '' };
}

/** RFC 2047 encodes a display name only when it is not plain ASCII. */
function encodeDisplayName(name) {
  if (!name) return '';
  if (/^[ -~]*$/.test(name)) return `"${name.replace(/"/g, '\\"')}"`;
  return `=?utf-8?B?${Buffer.from(name, 'utf8').toString('base64')}?=`;
}

/**
 * The `From` this deployment can actually send as.
 *
 * The display name comes from EMAIL_SENDER_NAME (or the name half of
 * EMAIL_FROM); the address is the authenticated SMTP account, because that is
 * the only address the provider will accept. Falling back to EMAIL_FROM's
 * address when there is no SMTP user keeps the mock path readable.
 */
function resolveFrom() {
  const configured = parseAddress(env.email.from);
  const name = env.brand.emailSenderName || configured.name || env.brand.appName;
  const address = env.email.smtpUser || configured.address || 'no-reply@example.com';
  return { name, address, header: `${encodeDisplayName(name)} <${address}>` };
}

function base64Body(text) {
  return Buffer.from(text, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
}

/**
 * Whether the text can travel as-is, with no encoding layer over it.
 *
 * Worth checking because base64 is not free: a short ASCII message encoded as
 * base64 is what bulk and templated mail looks like, while a person's mail
 * client sends plain 7bit. On a message already fighting for the inbox from a
 * consumer address, that difference is one more thing not to look like.
 */
function isSevenBitSafe(text) {
  return (
    /^[\t\n\r\x20-\x7E]*$/.test(text) &&
    text.split(/\r?\n/).every((line) => line.length <= 990)
  );
}

/**
 * Doubles any leading dot. SMTP ends the body at a line holding a single dot,
 * so content lines that start with one have to be escaped (RFC 5321 §4.5.2).
 * Base64 never emits one, which is why only the 7bit path needs this.
 */
function dotStuff(text) {
  return text.replace(/^\./gm, '..');
}

async function sendViaMock({ to, subject, text }) {
  logger.warn('--------------------------------------------------------');
  logger.warn(`[MOCK EMAIL] from: ${resolveFrom().header}`);
  logger.warn(`[MOCK EMAIL] to: ${to}`);
  logger.warn(`[MOCK EMAIL] subject: ${subject}`);
  logger.warn(`[MOCK EMAIL] ${text}`);
  logger.warn('--------------------------------------------------------');
  return { mocked: true };
}

/** Reads SMTP reply lines until one without a continuation dash arrives. */
function readReply(socket) {
  return new Promise((resolve, reject) => {
    let buffer = '';

    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/).filter(Boolean);
      const last = lines[lines.length - 1];
      // A final reply line is "250 text"; a continuation is "250-text".
      if (last && /^\d{3} /.test(last)) {
        cleanup();
        const code = Number.parseInt(last.slice(0, 3), 10);
        resolve({ code, text: buffer.trim() });
      }
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('SMTP server closed the connection unexpectedly.'));
    };
    function cleanup() {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    }

    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

async function command(socket, line, expectedCodes) {
  if (line !== null) socket.write(`${line}\r\n`);
  const reply = await readReply(socket);
  if (expectedCodes && !expectedCodes.includes(reply.code)) {
    /**
     * The reply text can echo credentials back on an AUTH failure and always
     * names the recipient on a RCPT failure, so the command sent is reported
     * by its verb only and the server's own text is kept to one line.
     */
    const verb = line ? String(line).split(' ')[0] : 'greeting';
    const firstLine = String(reply.text).split(/\r?\n/)[0];
    throw new Error(`SMTP ${verb} failed: ${firstLine}`);
  }
  return reply;
}

function base64Buffer(buffer) {
  return buffer.toString('base64').replace(/(.{76})/g, '$1\r\n');
}

/** Builds MIME headers + body with optional HTML and inline CID attachments. */
function buildMimeMessage({ from, to, replyTo, subject, text, html, attachments = [] }) {
  const plainSevenBit = !html && isSevenBitSafe(text);
  const inlineAttachments = html ? attachments.filter((att) => att && att.content && att.contentId) : [];
  const altBoundary = `pp_alt_${crypto.randomBytes(12).toString('hex')}`;
  const relBoundary = `pp_rel_${crypto.randomBytes(12).toString('hex')}`;
  const messageId = `<${crypto.randomUUID()}@${from.address.split('@')[1] || 'localhost'}>`;

  const commonHeaders = [
    `From: ${from.header}`,
    `To: ${to}`,
    `Reply-To: ${replyTo || from.address}`,
    `Subject: ${subject}`,
    `Message-ID: ${messageId}`,
    `Date: ${new Date().toUTCString()}`,
    /**
     * RFC 3834. Says plainly that this is machine-generated transactional
     * mail rather than a bulk campaign, which is the distinction a filter is
     * trying to make when it decides between the inbox and Spam.
     */
    'Auto-Submitted: auto-generated',
    'MIME-Version: 1.0',
  ];

  if (!html) {
    return {
      headers: [
        ...commonHeaders,
        'Content-Type: text/plain; charset=utf-8',
        `Content-Transfer-Encoding: ${plainSevenBit ? '7bit' : 'base64'}`,
      ].join('\r\n'),
      body: plainSevenBit ? dotStuff(text.replace(/\r?\n/g, '\r\n')) : base64Body(text),
    };
  }

  const altPart = [
    `--${altBoundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Body(text),
    `--${altBoundary}`,
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Body(html),
    `--${altBoundary}--`,
  ].join('\r\n');

  if (!inlineAttachments.length) {
    return {
      headers: [
        ...commonHeaders,
        `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
      ].join('\r\n'),
      body: altPart,
    };
  }

  const attachmentParts = inlineAttachments.map((att) => {
    const filename = att.filename || 'inline.png';
    const contentType = att.contentType || 'application/octet-stream';
    const data = Buffer.isBuffer(att.content) ? att.content : Buffer.from(att.content);
    return [
      `--${relBoundary}`,
      `Content-Type: ${contentType}; name="${filename}"`,
      'Content-Transfer-Encoding: base64',
      `Content-ID: <${att.contentId}>`,
      `Content-Disposition: inline; filename="${filename}"`,
      '',
      base64Buffer(data),
    ].join('\r\n');
  });

  return {
    headers: [
      ...commonHeaders,
      `Content-Type: multipart/related; type="multipart/alternative"; boundary="${relBoundary}"`,
    ].join('\r\n'),
    body: [
      `--${relBoundary}`,
      `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
      '',
      altPart,
      ...attachmentParts,
      `--${relBoundary}--`,
    ].join('\r\n'),
  };
}

async function sendViaSmtp({ to, subject, text, html, attachments = [] }) {
  const { smtpHost, smtpPort, smtpUser, smtpPassword } = env.email;
  if (!smtpHost || !smtpUser || !smtpPassword) {
    throw new Error('EMAIL_PROVIDER=smtp but SMTP_HOST / SMTP_USER / SMTP_PASSWORD are not all set.');
  }

  const from = resolveFrom();

  // Port 465 is implicit TLS; 587 and 25 start plain and upgrade via STARTTLS.
  const implicitTls = smtpPort === 465;
  let socket = implicitTls
    ? tls.connect({ host: smtpHost, port: smtpPort, servername: smtpHost })
    : net.connect({ host: smtpHost, port: smtpPort });

  const guardTimeout = (s) => {
    s.setTimeout(20000);
    s.on('timeout', () => s.destroy(new Error('SMTP connection timed out.')));
  };
  guardTimeout(socket);

  await new Promise((resolve, reject) => {
    socket.once(implicitTls ? 'secureConnect' : 'connect', resolve);
    socket.once('error', reject);
  });

  try {
    await command(socket, null, [220]);
    // EHLO names the client, not the server it is calling.
    await command(socket, 'EHLO localhost', [250]);

    if (!implicitTls) {
      await command(socket, 'STARTTLS', [220]);
      socket = tls.connect({ socket, servername: smtpHost });
      guardTimeout(socket);
      await new Promise((resolve, reject) => {
        socket.once('secureConnect', resolve);
        socket.once('error', reject);
      });
      await command(socket, 'EHLO localhost', [250]);
    }

    const credentials = Buffer.from(`\0${smtpUser}\0${smtpPassword}`).toString('base64');
    await command(socket, `AUTH PLAIN ${credentials}`, [235]);

    await command(socket, `MAIL FROM:<${from.address}>`, [250]);
    await command(socket, `RCPT TO:<${to}>`, [250, 251]);
    await command(socket, 'DATA', [354]);

    const { headers, body } = buildMimeMessage({
      from,
      to,
      replyTo: env.email.replyTo,
      subject,
      text,
      html,
      attachments,
    });

    await command(socket, `${headers}\r\n\r\n${body}\r\n.`, [250]);

    await command(socket, 'QUIT', [221]).catch(() => {});
    return { mocked: false };
  } finally {
    socket.end();
    socket.destroy();
  }
}

/**
 * Sends one message. `html` is optional; when present the message goes out as
 * multipart/alternative and `text` is the fallback an inbox without HTML sees.
 */
async function sendEmail({ to, subject, text, html, attachments = [] }) {
  // Dropped here rather than at each call site, so every message this server
  // sends obeys one setting. See env.email.sendHtml for why it exists.
  const body = env.email.sendHtml ? html : undefined;

  switch (env.email.provider) {
    case 'smtp':
      return sendViaSmtp({ to, subject, text, html: body, attachments: body ? attachments : [] });
    case 'mock':
      return sendViaMock({ to, subject, text });
    default:
      throw new Error(`Unknown EMAIL_PROVIDER "${env.email.provider}". Use "mock" or "smtp".`);
  }
}

const isMocked = () => env.email.provider === 'mock';

module.exports = { sendEmail, isMocked, resolveFrom, parseAddress, buildMimeMessage };
