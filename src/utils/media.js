'use strict';

const { env } = require('../config/env');

/**
 * Turning a stored image reference into something a client can actually fetch.
 *
 * The problem this exists to fix
 * -----------------------------
 * With `STORAGE_PROVIDER=local`, an uploaded photo's URL used to be built from
 * the *uploading request's* host. An admin working at `http://localhost:5000`
 * therefore wrote `http://localhost:5000/uploads/vehicles/ab12.jpg` into
 * MongoDB — and `localhost` on an Android emulator is the emulator, not the
 * developer's machine. The mobile app then asked itself for the photo, got
 * nothing, and because `Image.network` has no timeout the vehicle screen span
 * forever. The photo was never missing; it was unreachable, which looks
 * identical to the customer and very different to whoever has to fix it.
 *
 * So a locally stored photo is serialised as a **root-relative path** and each
 * client resolves it against the API origin it is already talking to. A client
 * that can reach the API can by definition reach a path on the same origin,
 * which is the property the absolute URL threw away.
 *
 * `STORAGE_PUBLIC_BASE_URL` overrides that with an absolute base, which is what
 * a real deployment behind a CDN wants. Cloudinary URLs are already absolute
 * and are passed through untouched.
 */

/** `/uploads`, with exactly one leading slash and none trailing. */
function localMount() {
  return `/${String(env.storage.localDir || 'uploads').replace(/^\/+|\/+$/g, '')}`;
}

/**
 * True when this URL points at a file *this* server serves.
 *
 * Tested on the path rather than the host, deliberately. The host in a stored
 * row could be `localhost`, a LAN address, a container name or a since-changed
 * domain, and guessing which of those is "us" is hopeless. The mount path is
 * ours by construction: nothing else writes `/uploads/...`, and a Cloudinary
 * URL's path never begins with it.
 */
function isLocallyServed(pathname) {
  const mount = localMount();
  return pathname === mount || pathname.startsWith(`${mount}/`);
}

/**
 * The URL to hand a client for one stored image reference.
 *
 * Returns null for anything empty, so a caller can filter rather than render a
 * broken image.
 */
function toPublicUrl(stored) {
  const value = String(stored || '').trim();
  if (!value) return null;

  let pathname = null;

  if (/^https?:\/\//i.test(value)) {
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      // Not parseable. Hand it back as-is rather than dropping a photo over a
      // URL this function failed to understand.
      return value;
    }

    // Cloudinary, S3, a CDN - somebody else's origin, and correct already.
    if (!isLocallyServed(parsed.pathname)) return value;

    pathname = `${parsed.pathname}${parsed.search || ''}`;
  } else {
    pathname = value.startsWith('/') ? value : `/${value}`;
    if (!isLocallyServed(pathname)) return value;
  }

  const base = String(env.storage.publicBaseUrl || '').replace(/\/+$/, '');
  return base ? `${base}${pathname}` : pathname;
}

/** [toPublicUrl] over a list, dropping anything that resolved to nothing. */
function toPublicUrls(values) {
  if (!Array.isArray(values)) return [];
  return values.map(toPublicUrl).filter(Boolean);
}

module.exports = { toPublicUrl, toPublicUrls, localMount, isLocallyServed };
