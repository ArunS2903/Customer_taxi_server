'use strict';

const crypto = require('crypto');
const fs = require('fs/promises');
const path = require('path');
const mongoose = require('mongoose');

const { env } = require('../config/env');
const logger = require('../config/logger');
const ApiError = require('../utils/ApiError');
const VehicleImageAsset = require('../models/VehicleImageAsset');
const {
  ALLOWED_IMAGE_MIME_TYPES,
  IMAGE_EXTENSION_BY_MIME,
} = require('../constants/vehicle');

/**
 * Image storage, switchable by STORAGE_PROVIDER.
 *
 *   database   - stores image bytes in MongoDB, served by the public API.
 *   local      - writes under backend/<STORAGE_LOCAL_DIR>, served over HTTP by
 *                this server. Development only; files vanish on a container
 *                redeploy and are not shared between instances.
 *   cloudinary - uploads and keeps only the returned secure URL in MongoDB.
 *
 * Cloudinary is called over its plain REST API with a signed request rather
 * than through the `cloudinary` package, for the same reason email.provider.js
 * speaks SMTP directly: one endpoint is not worth a dependency, and the
 * signature is four lines of crypto.
 *
 * All providers return the same shape, so the controller never branches:
 *   { url, storageKey, provider, width, height, bytes, format }
 */

/**
 * Validates a buffer really is one of the allowed image types.
 *
 * The MIME type on an upload is supplied by the client and is trivially
 * spoofed, so the first bytes are checked too. This is what stops someone
 * posting an HTML or SVG payload as `image/png` and getting it served back
 * from our own origin, which would be a stored-XSS vector.
 */
function assertRealImage(buffer, declaredMime) {
  if (!ALLOWED_IMAGE_MIME_TYPES.includes(declaredMime)) {
    throw ApiError.badRequest(
      'Only JPG, PNG and WEBP images are allowed.',
      'UNSUPPORTED_IMAGE_TYPE',
      { mimeType: declaredMime }
    );
  }

  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    throw ApiError.badRequest('That file is empty or truncated.', 'INVALID_IMAGE');
  }

  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isPng =
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a;
  // WEBP is a RIFF container: "RIFF" .... "WEBP".
  const isWebp =
    buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';

  const actual = (isJpeg && 'image/jpeg') || (isPng && 'image/png') || (isWebp && 'image/webp') || null;

  if (!actual) {
    throw ApiError.badRequest(
      'That file is not a valid JPG, PNG or WEBP image.',
      'INVALID_IMAGE'
    );
  }

  if (actual !== declaredMime) {
    throw ApiError.badRequest(
      `That file says it is ${declaredMime} but its contents are ${actual}.`,
      'IMAGE_TYPE_MISMATCH'
    );
  }

  return actual;
}

/**
 * Reads the pixel dimensions straight out of the header.
 *
 * Only the headers are parsed - no decoding and no image library - because the
 * dimensions are wanted for display hints, not for processing. Returns nulls
 * rather than throwing if a header is in a form this does not recognise, since
 * an unknown size is not a reason to refuse a valid image.
 */
function readDimensions(buffer, mime) {
  try {
    if (mime === 'image/png') {
      // IHDR width/height are big-endian uint32 at offsets 16 and 20.
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }

    if (mime === 'image/jpeg') {
      // Walk the segment markers to the first Start-Of-Frame.
      let offset = 2;
      while (offset < buffer.length - 9) {
        if (buffer[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const marker = buffer[offset + 1];
        // SOF0..SOF15, excluding the DHT/DAC/RST markers in that range.
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return {
            height: buffer.readUInt16BE(offset + 5),
            width: buffer.readUInt16BE(offset + 7),
          };
        }
        offset += 2 + buffer.readUInt16BE(offset + 2);
      }
      return { width: null, height: null };
    }

    if (mime === 'image/webp') {
      const format = buffer.toString('ascii', 12, 16);

      if (format === 'VP8X') {
        // Extended: 24-bit little-endian (width - 1) and (height - 1).
        return {
          width: (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16)) + 1,
          height: (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16)) + 1,
        };
      }

      if (format === 'VP8 ') {
        // Lossy: 14-bit dimensions after the 3-byte start code.
        return {
          width: buffer.readUInt16LE(26) & 0x3fff,
          height: buffer.readUInt16LE(28) & 0x3fff,
        };
      }

      if (format === 'VP8L') {
        const bits = buffer.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
    }
  } catch (err) {
    logger.debug(`Could not read image dimensions: ${err.message}`);
  }

  return { width: null, height: null };
}

/** `vehicles/<id>/<random>.<ext>` - unguessable, so one URL does not leak the rest. */
function buildObjectName(mime, { folder = 'vehicles' } = {}) {
  const extension = IMAGE_EXTENSION_BY_MIME[mime] || 'jpg';
  const random = crypto.randomBytes(16).toString('hex');
  return `${folder}/${random}.${extension}`;
}

/** Absolute path of the local upload root, resolved once. */
function localRoot() {
  return path.resolve(__dirname, '..', '..', env.storage.localDir);
}

/**
 * Builds the public URL for a locally stored file.
 *
 * STORAGE_PUBLIC_BASE_URL wins when set. Otherwise the URL is derived from the
 * incoming request, which keeps development working on localhost, a LAN IP and
 * an ngrok tunnel without reconfiguration.
 */
/**
 * The stored reference for a locally saved file.
 *
 * Root-relative unless `STORAGE_PUBLIC_BASE_URL` names an absolute base, and
 * deliberately *not* built from the uploading request's host. That is the bug
 * this replaced: an admin uploading at `http://localhost:5000` wrote that host
 * into MongoDB, and `localhost` on a phone is the phone. See utils/media.js for
 * the whole story.
 *
 * `req` is still accepted so call sites need not change, and is now unused.
 */
function localUrlFor(objectName) {
  const base = String(env.storage.publicBaseUrl || '').replace(/\/+$/, '');
  const mount = String(env.storage.localDir || 'uploads').replace(/^\/+|\/+$/g, '');
  return `${base}/${mount}/${objectName}`;
}

async function uploadToLocal(buffer, mime, { req, folder } = {}) {
  const objectName = buildObjectName(mime, { folder });
  const target = path.join(localRoot(), objectName);

  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, buffer);

  const { width, height } = readDimensions(buffer, mime);

  return {
    url: localUrlFor(objectName),
    storageKey: objectName,
    provider: 'local',
    width,
    height,
    bytes: buffer.length,
    format: IMAGE_EXTENSION_BY_MIME[mime] || null,
  };
}

async function uploadToDatabase(buffer, mime) {
  const asset = await VehicleImageAsset.create({ data: buffer, contentType: mime });
  const url = `${env.apiPrefix}/public/vehicle-images/${asset._id}`;
  const { width, height } = readDimensions(buffer, mime);

  return {
    url,
    storageKey: asset._id.toString(),
    provider: 'database',
    width,
    height,
    bytes: buffer.length,
    format: IMAGE_EXTENSION_BY_MIME[mime] || null,
  };
}

async function deleteFromLocal(storageKey) {
  if (!storageKey) return false;

  // Refuse anything that could climb out of the upload directory.
  const target = path.resolve(localRoot(), storageKey);
  if (!target.startsWith(localRoot() + path.sep)) {
    logger.warn(`Refusing to delete outside the upload directory: ${storageKey}`);
    return false;
  }

  try {
    await fs.unlink(target);
    return true;
  } catch (err) {
    // Already gone is success as far as the caller is concerned.
    if (err.code === 'ENOENT') return true;
    logger.warn(`Could not delete ${storageKey}: ${err.message}`);
    return false;
  }
}

async function deleteFromDatabase(storageKey) {
  if (!storageKey || !mongoose.isValidObjectId(storageKey)) return false;
  const result = await VehicleImageAsset.deleteOne({ _id: storageKey });
  return result.deletedCount > 0;
}

/**
 * Cloudinary's signature: the parameters that are being signed, sorted by key,
 * joined as a query string, with the API secret appended, then SHA-1.
 */
function cloudinarySignature(params, apiSecret) {
  const canonical = Object.keys(params)
    .filter((key) => params[key] !== undefined && params[key] !== null && params[key] !== '')
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join('&');

  return crypto.createHash('sha1').update(`${canonical}${apiSecret}`).digest('hex');
}

async function uploadToCloudinary(buffer, mime, { folder } = {}) {
  const { cloudName, apiKey, apiSecret } = env.storage.cloudinary;

  if (!cloudName || !apiKey || !apiSecret) {
    throw ApiError.internal(
      'STORAGE_PROVIDER is cloudinary but CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET are not all set.',
      'STORAGE_NOT_CONFIGURED'
    );
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const targetFolder = folder || env.storage.cloudinary.folder;
  const signature = cloudinarySignature({ folder: targetFolder, timestamp }, apiSecret);

  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mime }));
  form.append('api_key', apiKey);
  form.append('timestamp', String(timestamp));
  form.append('folder', targetFolder);
  form.append('signature', signature);

  const response = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/image/upload`, {
    method: 'POST',
    body: form,
    // Without this a hung upload would hold the admin's request open.
    signal: AbortSignal.timeout(30000),
  });

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    logger.error(
      `Cloudinary upload failed (${response.status}): ${payload?.error?.message || 'no detail'}`
    );
    throw ApiError.internal(
      'The image could not be uploaded to the storage provider. Please try again.',
      'IMAGE_UPLOAD_FAILED'
    );
  }

  return {
    url: payload.secure_url,
    storageKey: payload.public_id,
    provider: 'cloudinary',
    width: payload.width ?? null,
    height: payload.height ?? null,
    bytes: payload.bytes ?? buffer.length,
    format: payload.format ?? null,
  };
}

async function deleteFromCloudinary(storageKey) {
  if (!storageKey) return false;

  const { cloudName, apiKey, apiSecret } = env.storage.cloudinary;
  if (!cloudName || !apiKey || !apiSecret) return false;

  const timestamp = Math.floor(Date.now() / 1000);
  const signature = cloudinarySignature({ public_id: storageKey, timestamp }, apiSecret);

  const form = new FormData();
  form.append('public_id', storageKey);
  form.append('api_key', apiKey);
  form.append('timestamp', String(timestamp));
  form.append('signature', signature);

  try {
    const response = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/image/destroy`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(15000),
    });
    const payload = await response.json().catch(() => ({}));
    return payload?.result === 'ok' || payload?.result === 'not found';
  } catch (err) {
    logger.warn(`Cloudinary delete failed for ${storageKey}: ${err.message}`);
    return false;
  }
}

/**
 * Validates and stores one image.
 *
 * Throws an ApiError the caller can pass straight to the error middleware; the
 * controller is responsible for the per-vehicle count limit, which this does
 * not know about.
 */
async function uploadImage(buffer, declaredMime, options = {}) {
  const mime = assertRealImage(buffer, declaredMime);

  if (buffer.length > env.storage.maxImageBytes) {
    const limitMb = Math.round(env.storage.maxImageBytes / (1024 * 1024));
    throw ApiError.badRequest(
      `Each image must be ${limitMb} MB or smaller.`,
      'IMAGE_TOO_LARGE',
      { maxBytes: env.storage.maxImageBytes, actualBytes: buffer.length }
    );
  }

  switch (env.storage.provider) {
    case 'database':
      return uploadToDatabase(buffer, mime);
    case 'cloudinary':
      return uploadToCloudinary(buffer, mime, options);
    case 'local':
      return uploadToLocal(buffer, mime, options);
    default:
      throw ApiError.internal(
        `Unknown STORAGE_PROVIDER "${env.storage.provider}". Use "database", "local" or "cloudinary".`,
        'STORAGE_NOT_CONFIGURED'
      );
  }
}

/**
 * Best-effort deletion. Never throws: an image asset that outlives its vehicle
 * reference is waste, not a failure the admin should see as an error.
 */
async function deleteImage(image) {
  if (!image?.storageKey) return false;

  // Delete through the provider that wrote it, not the one configured now -
  // a deployment that moved providers still has older image assets to clean up.
  const provider = image.provider || env.storage.provider;

  try {
    if (provider === 'database') return await deleteFromDatabase(image.storageKey);
    if (provider === 'cloudinary') return await deleteFromCloudinary(image.storageKey);
    return await deleteFromLocal(image.storageKey);
  } catch (err) {
    logger.warn(`Image delete failed for ${image.storageKey}: ${err.message}`);
    return false;
  }
}

/** Removes several images, reporting how many actually went. */
async function deleteImages(images = []) {
  const results = await Promise.all(images.map((image) => deleteImage(image)));
  return results.filter(Boolean).length;
}

/** Ensures the local upload directory exists. Called once at startup. */
async function ensureLocalDirectory() {
  if (env.storage.provider !== 'local') return null;
  const root = localRoot();
  await fs.mkdir(path.join(root, 'vehicles'), { recursive: true });
  return root;
}

module.exports = {
  uploadImage,
  deleteImage,
  deleteImages,
  ensureLocalDirectory,
  localRoot,
  assertRealImage,
  readDimensions,
};
