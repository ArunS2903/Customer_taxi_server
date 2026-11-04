'use strict';

const multer = require('multer');

const { env } = require('../config/env');
const ApiError = require('../utils/ApiError');
const {
  ALLOWED_IMAGE_MIME_TYPES,
  MAX_IMAGES_PER_VEHICLE,
} = require('../constants/vehicle');

/**
 * Multipart handling for vehicle photos.
 *
 * Files are buffered in memory rather than written to disk first, because
 * services/storage.service.js needs the bytes anyway (to verify the magic
 * number and to hand them to Cloudinary), and a temp file would mean cleaning
 * up after every failed validation.
 *
 * The limits here are the outer wall: multer refuses an oversized or
 * over-numerous upload before the route handler runs, so a 50 MB post is
 * rejected without being fully read into memory. The controller enforces the
 * per-vehicle total separately, since multer only sees one request at a time
 * and cannot know how many photos the vehicle already has.
 */

/** The effective cap: the env value, but never above the documented 5. */
const maxFiles = Math.min(env.storage.maxImagesPerVehicle, MAX_IMAGES_PER_VEHICLE);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: env.storage.maxImageBytes,
    files: maxFiles,
    // Keeps a crafted multipart body from exhausting memory on field parsing.
    fields: 30,
    fieldSize: 100 * 1024,
    parts: maxFiles + 30,
  },
  fileFilter(req, file, callback) {
    /**
     * A cheap first pass on the declared MIME type. The real check is the
     * magic-number test in storage.service.js - this one only avoids buffering
     * a file that is obviously not an image.
     */
    if (!ALLOWED_IMAGE_MIME_TYPES.includes(file.mimetype)) {
      return callback(
        ApiError.badRequest(
          `"${file.originalname}" is not a supported image. Only JPG, PNG and WEBP are allowed.`,
          'UNSUPPORTED_IMAGE_TYPE',
          { filename: file.originalname, mimeType: file.mimetype }
        )
      );
    }
    return callback(null, true);
  },
});

/**
 * Translates multer's own errors into the API's envelope.
 *
 * Without this a too-large upload surfaces as an unhandled MulterError and the
 * error middleware reports a generic 500, which tells the admin nothing about
 * what to fix.
 */
function handleUploadErrors(err, req, res, next) {
  if (!(err instanceof multer.MulterError)) return next(err);

  const limitMb = Math.round(env.storage.maxImageBytes / (1024 * 1024));

  switch (err.code) {
    case 'LIMIT_FILE_SIZE':
      return next(
        ApiError.badRequest(
          `Each image must be ${limitMb} MB or smaller.`,
          'IMAGE_TOO_LARGE',
          { maxBytes: env.storage.maxImageBytes }
        )
      );

    case 'LIMIT_FILE_COUNT':
    case 'LIMIT_PART_COUNT':
      return next(
        ApiError.badRequest(
          `You can upload at most ${maxFiles} photo${maxFiles === 1 ? '' : 's'} at a time.`,
          'TOO_MANY_IMAGES',
          { maxImages: maxFiles }
        )
      );

    case 'LIMIT_UNEXPECTED_FILE':
      return next(
        ApiError.badRequest(
          `Unexpected file field "${err.field}". Send photos as "images".`,
          'UNEXPECTED_FILE_FIELD',
          { field: err.field }
        )
      );

    default:
      return next(
        ApiError.badRequest(`Upload failed: ${err.message}`, 'UPLOAD_FAILED', {
          code: err.code,
        })
      );
  }
}

/** Accepts up to `maxFiles` files on the `images` field. */
const vehicleImages = upload.array('images', maxFiles);

module.exports = { upload, vehicleImages, handleUploadErrors, maxFiles };
