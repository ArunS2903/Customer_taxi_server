'use strict';

const express = require('express');
const controller = require('../../controllers/admin/vehicle.controller');
const { validate } = require('../../middleware/validate');
const { requireAdmin } = require('../../middleware/adminAuth');
const { adminUploadLimiter } = require('../../middleware/rateLimit');
const { vehicleImages, handleUploadErrors } = require('../../middleware/upload');
const schemas = require('../../validators/vehicle');

const router = express.Router();

// Fleet data is business data; the whole subtree needs a session.
router.use(requireAdmin);

/**
 * The multipart chain, used by create and by the image-append route.
 *
 * Order matters: multer has to parse the body before `validate` can see the
 * text fields, and `handleUploadErrors` has to sit immediately after multer so
 * a LIMIT_FILE_SIZE becomes a 400 with a useful message rather than reaching
 * the generic error handler as a 500.
 */
const withImages = [adminUploadLimiter, vehicleImages, handleUploadErrors];

/** GET /admin/vehicles - filters, search, sorting, pagination. */
router.get('/', validate(schemas.listVehiclesQuerySchema, 'query'), controller.listVehicles);

/**
 * The two fixed paths are declared before /:vehicleId so "options" and
 * "summary" are not read as ids.
 */

/** GET /admin/vehicles/options - enum values, categories and the image limits. */
router.get('/options', controller.getOptions);

/** GET /admin/vehicles/summary - how many are available, booked, in the workshop. */
router.get('/summary', controller.getSummary);

/** POST /admin/vehicles - multipart; up to 5 photos on the `images` field. */
router.post('/', ...withImages, validate(schemas.createVehicleSchema), controller.createVehicle);

/** GET /admin/vehicles/:vehicleId */
router.get(
  '/:vehicleId',
  validate(schemas.vehicleIdParamSchema, 'params'),
  controller.getVehicle
);

/** PUT /admin/vehicles/:vehicleId - JSON, partial. Photos have their own routes. */
router.put(
  '/:vehicleId',
  validate(schemas.vehicleIdParamSchema, 'params'),
  validate(schemas.updateVehicleSchema),
  controller.updateVehicle
);

/** PATCH /admin/vehicles/:vehicleId/availability */
router.patch(
  '/:vehicleId/availability',
  validate(schemas.vehicleIdParamSchema, 'params'),
  validate(schemas.updateAvailabilitySchema),
  controller.updateAvailability
);

/** DELETE /admin/vehicles/:vehicleId - removes the vehicle and its photos. */
router.delete(
  '/:vehicleId',
  validate(schemas.vehicleIdParamSchema, 'params'),
  controller.deleteVehicle
);

// --- Photos -----------------------------------------------------------------

/** POST /admin/vehicles/:vehicleId/images - appends, respecting the total cap. */
router.post(
  '/:vehicleId/images',
  validate(schemas.vehicleIdParamSchema, 'params'),
  ...withImages,
  controller.addImages
);

/** PATCH /admin/vehicles/:vehicleId/images/reorder - before the :imageId routes. */
router.patch(
  '/:vehicleId/images/reorder',
  validate(schemas.vehicleIdParamSchema, 'params'),
  validate(schemas.reorderImagesSchema),
  controller.reorderImages
);

/** PATCH /admin/vehicles/:vehicleId/images/:imageId/primary */
router.patch(
  '/:vehicleId/images/:imageId/primary',
  validate(schemas.imageIdParamSchema, 'params'),
  controller.setPrimaryImage
);

/** DELETE /admin/vehicles/:vehicleId/images/:imageId */
router.delete(
  '/:vehicleId/images/:imageId',
  validate(schemas.imageIdParamSchema, 'params'),
  controller.deleteImage
);

module.exports = router;
