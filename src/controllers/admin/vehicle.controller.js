'use strict';

const mongoose = require('mongoose');

const Vehicle = require('../../models/Vehicle');
const VehicleType = require('../../models/VehicleType');
const Booking = require('../../models/Booking');
const ApiError = require('../../utils/ApiError');
const asyncHandler = require('../../utils/asyncHandler');
const logger = require('../../config/logger');
const { env } = require('../../config/env');
const { ok, created, paginated } = require('../../utils/ApiResponse');
const storage = require('../../services/storage.service');
const activityLog = require('../../services/activityLog.service');
const { AUDIT_ACTION } = require('../../constants/admin');
const { MAX_IMAGES_PER_VEHICLE, AVAILABILITY_STATUS } = require('../../constants/vehicle');

/**
 * Vehicle CRUD and photo management.
 *
 * The image cap is enforced here as well as in middleware/upload.js, and the
 * two checks are not redundant: multer only sees the files in one request, so
 * it stops a single 9-photo post, while this controller compares the upload
 * against what the vehicle already has and so stops five posts of two.
 *
 * Uploads are transactional-ish by hand: files go to storage first, then the
 * document is saved, and if the save fails the just-uploaded files are deleted
 * again. Without that an admin whose save failed validation would leave orphans
 * in Cloudinary on every retry.
 */

/** The effective per-vehicle cap. */
function imageLimit() {
  return Math.min(env.storage.maxImagesPerVehicle, MAX_IMAGES_PER_VEHICLE);
}

async function findVehicleOr404(vehicleId) {
  if (!mongoose.isValidObjectId(vehicleId)) {
    throw ApiError.notFound('Vehicle not found.', 'VEHICLE_NOT_FOUND');
  }

  const vehicle = await Vehicle.findById(vehicleId);
  if (!vehicle) {
    throw ApiError.notFound('Vehicle not found.', 'VEHICLE_NOT_FOUND');
  }
  return vehicle;
}

/** Confirms a referenced VehicleType exists, so a bad id fails loudly. */
async function assertVehicleTypeExists(vehicleTypeId) {
  if (!vehicleTypeId) return;
  const exists = await VehicleType.exists({ _id: vehicleTypeId });
  if (!exists) {
    throw ApiError.badRequest(
      'That vehicle category does not exist.',
      'VEHICLE_TYPE_NOT_FOUND',
      { field: 'vehicleTypeId' }
    );
  }
}

/**
 * Stores every uploaded file, rolling back the ones that succeeded if a later
 * one fails. A half-uploaded set would otherwise be charged for and never
 * referenced.
 */
async function uploadAll(files, req) {
  const stored = [];

  try {
    for (const file of files) {
      const result = await storage.uploadImage(file.buffer, file.mimetype, {
        req,
        folder: env.storage.provider === 'cloudinary' ? env.storage.cloudinary.folder : 'vehicles',
      });
      stored.push(result);
    }
    return stored;
  } catch (err) {
    if (stored.length) {
      await storage.deleteImages(stored);
      logger.warn(`Rolled back ${stored.length} uploaded image(s) after a failure.`);
    }
    throw err;
  }
}

// --- GET /admin/vehicles ----------------------------------------------------

const listVehicles = asyncHandler(async (req, res) => {
  const {
    page,
    limit,
    category,
    availabilityStatus,
    fuelType,
    transmission,
    isActive,
    vehicleTypeId,
    search,
    minPricePerDay,
    maxPricePerDay,
    sortBy,
    sortDir,
  } = req.query;

  const query = {};

  if (category) query.category = category;
  if (availabilityStatus) query.availabilityStatus = availabilityStatus;
  if (fuelType) query.fuelType = fuelType;
  if (transmission) query.transmission = transmission;
  if (isActive !== undefined) query.isActive = isActive;
  if (vehicleTypeId) query.vehicleTypeId = vehicleTypeId;

  if (minPricePerDay !== undefined || maxPricePerDay !== undefined) {
    query.pricePerDay = {};
    if (minPricePerDay !== undefined) query.pricePerDay.$gte = minPricePerDay;
    if (maxPricePerDay !== undefined) query.pricePerDay.$lte = maxPricePerDay;
  }

  if (search) {
    /**
     * A regex rather than the text index, so a partial plate like "AB12"
     * matches - $text only matches whole terms. The input is escaped, because
     * an unescaped regex from a query string is both a correctness bug and a
     * denial-of-service risk.
     */
    const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(escaped, 'i');
    query.$or = [
      { name: pattern },
      { brand: pattern },
      { model: pattern },
      { registrationNumber: pattern },
    ];
  }

  const sort = { [sortBy]: sortDir === 'asc' ? 1 : -1 };

  const [items, total] = await Promise.all([
    Vehicle.find(query)
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('vehicleTypeId', 'name code'),
    Vehicle.countDocuments(query),
  ]);

  return paginated(
    res,
    items.map((vehicle) => vehicle.toAdminJSON()),
    { page, limit, total }
  );
});

// --- GET /admin/vehicles/options --------------------------------------------

/**
 * The dropdown data the create/edit form needs, in one request: the enum
 * values and the bookable categories. Serving them from the server means the
 * form cannot offer an option the API would reject.
 */
const getOptions = asyncHandler(async (req, res) => {
  const {
    VEHICLE_CATEGORY_VALUES,
    FUEL_TYPE_VALUES,
    TRANSMISSION_VALUES,
    AVAILABILITY_STATUS_VALUES,
    ALLOWED_IMAGE_MIME_TYPES,
  } = require('../../constants/vehicle');

  const vehicleTypes = await VehicleType.find({}).sort({ sortOrder: 1, name: 1 });

  return ok(
    res,
    {
      categories: VEHICLE_CATEGORY_VALUES,
      fuelTypes: FUEL_TYPE_VALUES,
      transmissions: TRANSMISSION_VALUES,
      availabilityStatuses: AVAILABILITY_STATUS_VALUES,
      vehicleTypes: vehicleTypes.map((type) => ({
        id: type._id.toString(),
        name: type.name,
        code: type.code,
        isActive: type.isActive,
      })),
      images: {
        maxPerVehicle: imageLimit(),
        maxBytes: env.storage.maxImageBytes,
        maxMegabytes: Math.round(env.storage.maxImageBytes / (1024 * 1024)),
        allowedMimeTypes: ALLOWED_IMAGE_MIME_TYPES,
        provider: env.storage.provider,
      },
    },
    'OK'
  );
});

// --- GET /admin/vehicles/summary --------------------------------------------

/**
 * How many vehicles are available, booked or in the workshop.
 *
 * Separate from the list response because the figures describe the whole
 * fleet, not the page of results a filter happened to return: "3 available"
 * must not change when the operator searches for a plate.
 */
const getSummary = asyncHandler(async (req, res) => {
  const vehicles = await Vehicle.availabilityCounts();
  return ok(res, { vehicles }, 'OK');
});

// --- GET /admin/vehicles/:vehicleId -----------------------------------------

const getVehicle = asyncHandler(async (req, res) => {
  const vehicle = await Vehicle.findById(req.params.vehicleId).populate(
    'vehicleTypeId',
    'name code'
  );

  if (!vehicle) {
    throw ApiError.notFound('Vehicle not found.', 'VEHICLE_NOT_FOUND');
  }

  // How often this car has actually been used, for the detail page.
  const bookingCount = vehicle.vehicleTypeId
    ? await Booking.countDocuments({ vehicleTypeId: vehicle.vehicleTypeId._id || vehicle.vehicleTypeId })
    : 0;

  return ok(
    res,
    {
      vehicle: vehicle.toAdminJSON(),
      // Bookings are counted per category, since the existing Booking model
      // records the category rather than a specific car.
      stats: { bookingsForCategory: bookingCount },
    },
    'OK'
  );
});

// --- POST /admin/vehicles ---------------------------------------------------

const createVehicle = asyncHandler(async (req, res) => {
  const payload = req.body;
  const files = req.files || [];

  if (files.length > imageLimit()) {
    throw ApiError.badRequest(
      `A vehicle can have at most ${imageLimit()} photos. You sent ${files.length}.`,
      'TOO_MANY_IMAGES',
      { maxImages: imageLimit(), received: files.length }
    );
  }

  await assertVehicleTypeExists(payload.vehicleTypeId);

  // Check the plate before spending an upload on a vehicle that cannot save.
  const normalisedPlate = String(payload.registrationNumber).toUpperCase().replace(/[\s-]/g, '');
  const clash = await Vehicle.findOne({ registrationNumber: normalisedPlate });
  if (clash) {
    throw ApiError.conflict(
      `A vehicle with registration ${normalisedPlate} already exists.`,
      'REGISTRATION_EXISTS',
      { field: 'registrationNumber' }
    );
  }

  const stored = files.length ? await uploadAll(files, req) : [];

  try {
    const vehicle = await Vehicle.create({
      ...payload,
      images: stored.map((image, index) => ({
        ...image,
        // The first photo becomes the cover unless the admin reorders later.
        isPrimary: index === 0,
        sortOrder: index,
      })),
      createdBy: req.admin._id,
      updatedBy: req.admin._id,
    });

    void activityLog.recordAudit({
      action: AUDIT_ACTION.VEHICLE_CREATED,
      admin: req.admin,
      req,
      targetType: 'vehicle',
      targetId: vehicle._id,
      targetLabel: `${vehicle.name} (${vehicle.registrationNumber})`,
      changes: {
        registrationNumber: vehicle.registrationNumber,
        category: vehicle.category,
        pricePerDay: vehicle.pricePerDay,
        images: vehicle.images.length,
      },
    });

    logger.info(
      `Vehicle ${vehicle.registrationNumber} created by admin ${req.admin.username} ` +
        `(${vehicle.images.length} photo(s))`
    );

    await vehicle.populate('vehicleTypeId', 'name code');
    return created(res, { vehicle: vehicle.toAdminJSON() }, 'Vehicle created.');
  } catch (err) {
    // The document did not save, so the files have nothing pointing at them.
    if (stored.length) await storage.deleteImages(stored);
    throw err;
  }
});

// --- PUT /admin/vehicles/:vehicleId -----------------------------------------

const updateVehicle = asyncHandler(async (req, res) => {
  const vehicle = await findVehicleOr404(req.params.vehicleId);
  const payload = req.body;

  if (payload.vehicleTypeId !== undefined) {
    await assertVehicleTypeExists(payload.vehicleTypeId);
  }

  if (payload.registrationNumber !== undefined) {
    const normalised = String(payload.registrationNumber).toUpperCase().replace(/[\s-]/g, '');
    if (normalised !== vehicle.registrationNumber) {
      const clash = await Vehicle.findOne({
        registrationNumber: normalised,
        _id: { $ne: vehicle._id },
      });
      if (clash) {
        throw ApiError.conflict(
          `A vehicle with registration ${normalised} already exists.`,
          'REGISTRATION_EXISTS',
          { field: 'registrationNumber' }
        );
      }
    }
  }

  // Record what actually changed, for the audit trail.
  const changes = {};
  for (const [key, value] of Object.entries(payload)) {
    const before = vehicle[key];
    const changed = Array.isArray(value)
      ? JSON.stringify(before) !== JSON.stringify(value)
      : String(before ?? '') !== String(value ?? '');

    if (changed) {
      changes[key] = { from: before ?? null, to: value ?? null };
      vehicle[key] = value;
    }
  }

  if (!Object.keys(changes).length) {
    await vehicle.populate('vehicleTypeId', 'name code');
    return ok(res, { vehicle: vehicle.toAdminJSON() }, 'Nothing to change.');
  }

  vehicle.updatedBy = req.admin._id;
  await vehicle.save();

  void activityLog.recordAudit({
    action: AUDIT_ACTION.VEHICLE_UPDATED,
    admin: req.admin,
    req,
    targetType: 'vehicle',
    targetId: vehicle._id,
    targetLabel: `${vehicle.name} (${vehicle.registrationNumber})`,
    changes,
  });

  logger.info(
    `Vehicle ${vehicle.registrationNumber} updated by ${req.admin.username}: ` +
      Object.keys(changes).join(', ')
  );

  await vehicle.populate('vehicleTypeId', 'name code');
  return ok(res, { vehicle: vehicle.toAdminJSON() }, 'Vehicle updated.');
});

// --- PATCH /admin/vehicles/:vehicleId/availability --------------------------

const updateAvailability = asyncHandler(async (req, res) => {
  const vehicle = await findVehicleOr404(req.params.vehicleId);
  const { availabilityStatus } = req.body;

  const previous = vehicle.availabilityStatus;
  vehicle.availabilityStatus = availabilityStatus;
  vehicle.updatedBy = req.admin._id;
  await vehicle.save();

  void activityLog.recordAudit({
    action: AUDIT_ACTION.VEHICLE_UPDATED,
    admin: req.admin,
    req,
    targetType: 'vehicle',
    targetId: vehicle._id,
    targetLabel: `${vehicle.name} (${vehicle.registrationNumber})`,
    changes: { availabilityStatus: { from: previous, to: availabilityStatus } },
  });

  return ok(res, { vehicle: vehicle.toAdminJSON() }, 'Availability updated.');
});

// --- DELETE /admin/vehicles/:vehicleId --------------------------------------

/**
 * Removes a vehicle and its photos.
 *
 * The document goes first and the files after: a failed file delete leaves
 * waste in storage, which is recoverable, whereas deleting files before the
 * document could leave a live vehicle with broken image URLs.
 */
const deleteVehicle = asyncHandler(async (req, res) => {
  const vehicle = await findVehicleOr404(req.params.vehicleId);

  const snapshot = {
    name: vehicle.name,
    registrationNumber: vehicle.registrationNumber,
    category: vehicle.category,
    images: vehicle.images.length,
  };
  const images = [...vehicle.images];

  await vehicle.deleteOne();

  const removed = await storage.deleteImages(images);
  if (removed < images.length) {
    logger.warn(
      `Deleted vehicle ${snapshot.registrationNumber} but only removed ${removed}/${images.length} image file(s).`
    );
  }

  void activityLog.recordAudit({
    action: AUDIT_ACTION.VEHICLE_DELETED,
    admin: req.admin,
    req,
    targetType: 'vehicle',
    targetId: req.params.vehicleId,
    targetLabel: `${snapshot.name} (${snapshot.registrationNumber})`,
    changes: snapshot,
  });

  logger.info(`Vehicle ${snapshot.registrationNumber} deleted by ${req.admin.username}`);

  return ok(res, { deleted: true, id: req.params.vehicleId }, 'Vehicle deleted.');
});

// --- POST /admin/vehicles/:vehicleId/images ---------------------------------

const addImages = asyncHandler(async (req, res) => {
  const vehicle = await findVehicleOr404(req.params.vehicleId);
  const files = req.files || [];

  if (!files.length) {
    throw ApiError.badRequest('Attach at least one image.', 'NO_IMAGES');
  }

  /**
   * The check multer cannot make: how many photos this vehicle already has.
   * Without it, five separate two-photo uploads would reach ten.
   */
  const limit = imageLimit();
  const remaining = limit - vehicle.images.length;

  if (remaining <= 0) {
    throw ApiError.badRequest(
      `This vehicle already has the maximum of ${limit} photos. Delete one first.`,
      'TOO_MANY_IMAGES',
      { maxImages: limit, current: vehicle.images.length, remaining: 0 }
    );
  }

  if (files.length > remaining) {
    throw ApiError.badRequest(
      `This vehicle has ${vehicle.images.length} of ${limit} photos, so you can add ${remaining} more. You sent ${files.length}.`,
      'TOO_MANY_IMAGES',
      { maxImages: limit, current: vehicle.images.length, remaining, received: files.length }
    );
  }

  const stored = await uploadAll(files, req);

  try {
    const startOrder = vehicle.images.length;
    const hadNone = startOrder === 0;

    stored.forEach((image, index) => {
      vehicle.images.push({
        ...image,
        isPrimary: hadNone && index === 0,
        sortOrder: startOrder + index,
      });
    });

    vehicle.updatedBy = req.admin._id;
    await vehicle.save();

    void activityLog.recordAudit({
      action: AUDIT_ACTION.VEHICLE_IMAGES_CHANGED,
      admin: req.admin,
      req,
      targetType: 'vehicle',
      targetId: vehicle._id,
      targetLabel: `${vehicle.name} (${vehicle.registrationNumber})`,
      changes: { added: stored.length, total: vehicle.images.length },
    });

    return ok(
      res,
      { vehicle: vehicle.toAdminJSON(), added: stored.length },
      `${stored.length} photo${stored.length === 1 ? '' : 's'} added.`
    );
  } catch (err) {
    await storage.deleteImages(stored);
    throw err;
  }
});

// --- DELETE /admin/vehicles/:vehicleId/images/:imageId ----------------------

const deleteImage = asyncHandler(async (req, res) => {
  const vehicle = await findVehicleOr404(req.params.vehicleId);
  const { imageId } = req.params;

  const image = vehicle.images.id(imageId);
  if (!image) {
    throw ApiError.notFound('That photo is not on this vehicle.', 'IMAGE_NOT_FOUND');
  }

  const wasPrimary = image.isPrimary;
  const snapshot = { storageKey: image.storageKey, provider: image.provider };

  image.deleteOne();

  // The model's pre-validate hook re-points isPrimary and re-densifies
  // sortOrder, so removing the cover photo cannot leave the vehicle without one.
  vehicle.updatedBy = req.admin._id;
  await vehicle.save();

  await storage.deleteImage(snapshot);

  void activityLog.recordAudit({
    action: AUDIT_ACTION.VEHICLE_IMAGES_CHANGED,
    admin: req.admin,
    req,
    targetType: 'vehicle',
    targetId: vehicle._id,
    targetLabel: `${vehicle.name} (${vehicle.registrationNumber})`,
    changes: { deleted: imageId, wasPrimary, remaining: vehicle.images.length },
  });

  return ok(res, { vehicle: vehicle.toAdminJSON() }, 'Photo deleted.');
});

// --- PATCH /admin/vehicles/:vehicleId/images/:imageId/primary ---------------

const setPrimaryImage = asyncHandler(async (req, res) => {
  const vehicle = await findVehicleOr404(req.params.vehicleId);
  const { imageId } = req.params;

  const target = vehicle.images.id(imageId);
  if (!target) {
    throw ApiError.notFound('That photo is not on this vehicle.', 'IMAGE_NOT_FOUND');
  }

  for (const image of vehicle.images) {
    image.isPrimary = image._id.toString() === imageId;
  }

  vehicle.updatedBy = req.admin._id;
  await vehicle.save();

  void activityLog.recordAudit({
    action: AUDIT_ACTION.VEHICLE_IMAGES_CHANGED,
    admin: req.admin,
    req,
    targetType: 'vehicle',
    targetId: vehicle._id,
    targetLabel: `${vehicle.name} (${vehicle.registrationNumber})`,
    changes: { newPrimary: imageId },
  });

  return ok(res, { vehicle: vehicle.toAdminJSON() }, 'Cover photo updated.');
});

// --- PATCH /admin/vehicles/:vehicleId/images/reorder ------------------------

const reorderImages = asyncHandler(async (req, res) => {
  const vehicle = await findVehicleOr404(req.params.vehicleId);
  const { imageIds } = req.body;

  const current = vehicle.images.map((image) => image._id.toString());

  /**
   * The new order has to be a permutation of exactly the current ids. A
   * partial list would silently drop photos when sortOrder is reassigned, so
   * a mismatch is refused rather than reconciled.
   */
  const sameLength = imageIds.length === current.length;
  const sameMembers = sameLength && [...imageIds].sort().join() === [...current].sort().join();

  if (!sameMembers) {
    throw ApiError.badRequest(
      'Send every photo id for this vehicle, exactly once, in the new order.',
      'INVALID_IMAGE_ORDER',
      { expected: current.length, received: imageIds.length }
    );
  }

  const position = new Map(imageIds.map((id, index) => [id, index]));
  for (const image of vehicle.images) {
    image.sortOrder = position.get(image._id.toString());
  }

  vehicle.updatedBy = req.admin._id;
  await vehicle.save();

  void activityLog.recordAudit({
    action: AUDIT_ACTION.VEHICLE_IMAGES_CHANGED,
    admin: req.admin,
    req,
    targetType: 'vehicle',
    targetId: vehicle._id,
    targetLabel: `${vehicle.name} (${vehicle.registrationNumber})`,
    changes: { reordered: imageIds.length },
  });

  return ok(res, { vehicle: vehicle.toAdminJSON() }, 'Photo order updated.');
});

module.exports = {
  listVehicles,
  getOptions,
  getSummary,
  getVehicle,
  createVehicle,
  updateVehicle,
  updateAvailability,
  deleteVehicle,
  addImages,
  deleteImage,
  setPrimaryImage,
  reorderImages,
  AVAILABILITY_STATUS,
};
