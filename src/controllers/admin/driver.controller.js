'use strict';

const mongoose = require('mongoose');

const Driver = require('../../models/Driver');
const Vehicle = require('../../models/Vehicle');
const ApiError = require('../../utils/ApiError');
const asyncHandler = require('../../utils/asyncHandler');
const logger = require('../../config/logger');
const { ok, created, paginated } = require('../../utils/ApiResponse');
const activityLog = require('../../services/activityLog.service');
const { normalizePhone } = require('../../utils/phone');
const { AUDIT_ACTION } = require('../../constants/admin');
const { DRIVER_STATUS_VALUES } = require('../../constants/driver');

/**
 * Driver CRUD for the Driver Collection page.
 *
 * Three fields are unique and all three are checked here before the save
 * rather than left to the index: the driver ID, the mobile number and the
 * licence number. A duplicate-key error from MongoDB is an E11000 that names
 * an index, not a field an operator can act on, so each clash is turned into a
 * 409 that says which value is already taken and on whose record.
 */

/** The phone fields, normalised together so the rules cannot drift apart. */
const PHONE_FIELDS = ['phone', 'alternatePhone', 'emergencyContactPhone'];

/**
 * Rewrites every present phone field to E.164.
 *
 * utils/phone.js throws a 400 with its own message, which is the right answer
 * for `phone`; for the two optional numbers the message is re-pointed at the
 * field that actually failed, or the operator is told their main number is
 * wrong when it was the emergency contact.
 */
function normalisePhones(payload) {
  for (const field of PHONE_FIELDS) {
    if (payload[field] === undefined || payload[field] === null || payload[field] === '') continue;

    try {
      payload[field] = normalizePhone(payload[field]);
    } catch (err) {
      if (field === 'phone') throw err;
      throw ApiError.badRequest(err.message, 'INVALID_PHONE', { field });
    }
  }
  return payload;
}

async function findDriverOr404(id) {
  if (!mongoose.isValidObjectId(id)) {
    throw ApiError.notFound('Driver not found.', 'DRIVER_NOT_FOUND');
  }

  const driver = await Driver.findById(id);
  if (!driver) {
    throw ApiError.notFound('Driver not found.', 'DRIVER_NOT_FOUND');
  }
  return driver;
}

/** Confirms a referenced vehicle exists, so a stale id fails loudly. */
async function assertVehicleExists(vehicleId) {
  if (!vehicleId) return;

  const exists = await Vehicle.exists({ _id: vehicleId });
  if (!exists) {
    throw ApiError.badRequest('That vehicle does not exist.', 'VEHICLE_NOT_FOUND', {
      field: 'assignedVehicleId',
    });
  }
}

/**
 * Refuses a value that another driver already holds.
 *
 * `exceptId` is the driver being edited, so saving a record without touching
 * its own licence number does not report it as a clash with itself.
 *
 * `field` may be an indexed comparison key rather than the field the operator
 * typed into - `driverIdKey` rather than `driverId` - so `shownAs` and
 * `blames` keep the message and the highlighted input pointing at what they
 * actually filled in.
 */
async function assertUnique(field, value, { exceptId, label, code, shownAs, blames } = {}) {
  if (value === undefined || value === null || value === '') return;

  const query = { [field]: value };
  if (exceptId) query._id = { $ne: exceptId };

  const clash = await Driver.findOne(query).select('driverId fullName');
  if (!clash) return;

  throw ApiError.conflict(
    `${label} ${shownAs ?? value} is already on ${clash.fullName}'s record (${clash.driverId}).`,
    code,
    { field: blames ?? field, conflictingDriverId: clash.driverId }
  );
}

// --- GET /admin/drivers -----------------------------------------------------

const listDrivers = asyncHandler(async (req, res) => {
  const {
    page,
    limit,
    status,
    isActive,
    assignedVehicleId,
    unassigned,
    search,
    sortBy,
    sortDir,
  } = req.query;

  const query = {};

  if (status) query.status = status;
  if (isActive !== undefined) query.isActive = isActive;
  if (assignedVehicleId) query.assignedVehicleId = assignedVehicleId;
  // An explicit `false` is not a request for drivers that do have a car.
  if (unassigned === true) query.assignedVehicleId = null;

  if (search) {
    /**
     * A regex rather than a text index, so a partial code like `DRV-00` or the
     * tail of a phone number matches. The input is escaped: an unescaped regex
     * from a query string is both a correctness bug and a denial-of-service
     * risk.
     */
    const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(escaped, 'i');

    query.$or = [
      { driverId: pattern },
      { fullName: pattern },
      { phone: pattern },
      { licenceNumber: pattern },
      { city: pattern },
    ];

    /**
     * Also match the punctuation-free forms, so `drv0002` finds `DRV-0002` and
     * a licence typed with its hyphens finds the stripped one on file. Both are
     * skipped when the term has no alphanumerics left, since an empty pattern
     * matches every document.
     */
    const key = Driver.driverIdKeyOf(search);
    if (key) {
      query.$or.push({ driverIdKey: new RegExp(key, 'i') });
      query.$or.push({ licenceNumber: new RegExp(key, 'i') });
    }
  }

  const sort = { [sortBy]: sortDir === 'asc' ? 1 : -1 };

  const [items, total] = await Promise.all([
    Driver.find(query)
      .sort(sort)
      .skip((page - 1) * limit)
      .limit(limit)
      // The plate and the car's availability, so the roster can show whether
      // the vehicle this driver takes out is free.
      .populate('assignedVehicleId', 'name registrationNumber availabilityStatus'),
    Driver.countDocuments(query),
  ]);

  return paginated(
    res,
    items.map((driver) => driver.toAdminJSON()),
    { page, limit, total }
  );
});

// --- GET /admin/drivers/summary ---------------------------------------------

/**
 * The roster's headline counts, for the cards above the list. Separate from
 * the list response because the figures describe the whole collection, not the
 * page of results a filter happened to return.
 */
const getSummary = asyncHandler(async (req, res) => {
  const drivers = await Driver.statusCounts();
  return ok(res, { drivers }, 'OK');
});

// --- GET /admin/drivers/options ---------------------------------------------

/**
 * The dropdown data the create/edit form needs, in one request: the status
 * values, the next driver ID the sequence would hand out, and the fleet to
 * assign from. Serving them from the server means the form cannot offer an
 * option the API would reject.
 */
const getOptions = asyncHandler(async (req, res) => {
  const [vehicles, suggestedDriverId] = await Promise.all([
    Vehicle.find({}).sort({ name: 1 }).select('name registrationNumber availabilityStatus isActive'),
    // A preview, not a reservation - see Driver.peekNextDriverId.
    Driver.peekNextDriverId(),
  ]);

  return ok(
    res,
    {
      statuses: DRIVER_STATUS_VALUES,
      suggestedDriverId,
      vehicles: vehicles.map((vehicle) => ({
        id: vehicle._id.toString(),
        name: vehicle.name,
        registrationNumber: vehicle.registrationNumber,
        availabilityStatus: vehicle.availabilityStatus,
        isActive: vehicle.isActive,
      })),
    },
    'OK'
  );
});

// --- GET /admin/drivers/:id -------------------------------------------------

const getDriver = asyncHandler(async (req, res) => {
  const driver = await Driver.findById(req.params.id).populate(
    'assignedVehicleId',
    'name registrationNumber availabilityStatus'
  );

  if (!driver) {
    throw ApiError.notFound('Driver not found.', 'DRIVER_NOT_FOUND');
  }

  return ok(res, { driver: driver.toAdminJSON() }, 'OK');
});

// --- POST /admin/drivers ----------------------------------------------------

const createDriver = asyncHandler(async (req, res) => {
  const payload = normalisePhones({ ...req.body });

  await assertVehicleExists(payload.assignedVehicleId);

  /**
   * A blank driver ID means "give me the next one". The code is generated after
   * the other checks so an abandoned save does not consume a number.
   */
  if (payload.driverId) {
    payload.driverId = Driver.normaliseDriverId(payload.driverId);
  }

  payload.licenceNumber = Driver.normaliseLicence(payload.licenceNumber);

  await Promise.all([
    // Compared on the punctuation-free key, so `DRV0002` clashes with
    // `DRV-0002` rather than becoming a second, near-identical code.
    assertUnique('driverIdKey', Driver.driverIdKeyOf(payload.driverId), {
      label: 'Driver ID',
      code: 'DRIVER_ID_EXISTS',
      shownAs: payload.driverId,
      blames: 'driverId',
    }),
    assertUnique('phone', payload.phone, {
      label: 'Mobile number',
      code: 'DRIVER_PHONE_EXISTS',
    }),
    assertUnique('licenceNumber', payload.licenceNumber, {
      label: 'Licence number',
      code: 'LICENCE_EXISTS',
    }),
    assertUnique('email', payload.email, {
      label: 'Email address',
      code: 'DRIVER_EMAIL_EXISTS',
    }),
  ]);

  if (!payload.driverId) {
    payload.driverId = await Driver.nextDriverId();
  }

  const driver = await Driver.create({
    ...payload,
    createdBy: req.admin._id,
    updatedBy: req.admin._id,
  });

  void activityLog.recordAudit({
    action: AUDIT_ACTION.DRIVER_CREATED,
    admin: req.admin,
    req,
    targetType: 'driver',
    targetId: driver._id,
    targetLabel: `${driver.fullName} (${driver.driverId})`,
    changes: {
      driverId: driver.driverId,
      licenceNumber: driver.licenceNumber,
      status: driver.status,
      assignedVehicleId: driver.assignedVehicleId ? String(driver.assignedVehicleId) : null,
    },
  });

  logger.info(`Driver ${driver.driverId} created by admin ${req.admin.username}`);

  await driver.populate('assignedVehicleId', 'name registrationNumber availabilityStatus');
  return created(res, { driver: driver.toAdminJSON() }, 'Driver saved.');
});

// --- PUT /admin/drivers/:id -------------------------------------------------

const updateDriver = asyncHandler(async (req, res) => {
  const driver = await findDriverOr404(req.params.id);
  const payload = normalisePhones({ ...req.body });

  if (payload.assignedVehicleId !== undefined && payload.assignedVehicleId !== null) {
    await assertVehicleExists(payload.assignedVehicleId);
  }

  if (payload.driverId !== undefined) {
    payload.driverId = Driver.normaliseDriverId(payload.driverId);
  }

  if (payload.licenceNumber !== undefined) {
    payload.licenceNumber = Driver.normaliseLicence(payload.licenceNumber);
  }

  /**
   * Clearing the email has to unset the field, not store null.
   *
   * The unique index on `email` is sparse, which skips documents where the key
   * is *missing* - it does not skip documents where it is null. Store null on
   * two drivers and the second save fails with a duplicate-key error on a
   * field neither of them has. Assigning undefined makes Mongoose emit an
   * `$unset`, which is what sparse actually wants. The key stays on the
   * payload so the change loop below still records that it was cleared.
   */
  if (payload.email === null) {
    payload.email = undefined;
  }

  // Only the identifiers that actually changed are worth a uniqueness query.
  const checks = [
    ['phone', 'Mobile number', 'DRIVER_PHONE_EXISTS'],
    ['licenceNumber', 'Licence number', 'LICENCE_EXISTS'],
    ['email', 'Email address', 'DRIVER_EMAIL_EXISTS'],
  ].filter(([field]) => payload[field] !== undefined && payload[field] !== driver[field]);

  /**
   * The driver ID is checked on its key, which also means re-typing the same
   * code with different punctuation is not treated as a change at all.
   */
  const newKey =
    payload.driverId === undefined ? undefined : Driver.driverIdKeyOf(payload.driverId);

  await Promise.all([
    newKey !== undefined && newKey !== driver.driverIdKey
      ? assertUnique('driverIdKey', newKey, {
          exceptId: driver._id,
          label: 'Driver ID',
          code: 'DRIVER_ID_EXISTS',
          shownAs: payload.driverId,
          blames: 'driverId',
        })
      : null,
    ...checks.map(([field, label, code]) =>
      assertUnique(field, payload[field], { exceptId: driver._id, label, code })
    ),
  ]);

  // Record what actually changed, for the audit trail.
  const changes = {};
  for (const [key, value] of Object.entries(payload)) {
    const before = driver[key];
    const changed = String(before ?? '') !== String(value ?? '');

    if (changed) {
      changes[key] = { from: before ?? null, to: value ?? null };
      driver[key] = value;
    }
  }

  if (!Object.keys(changes).length) {
    await driver.populate('assignedVehicleId', 'name registrationNumber availabilityStatus');
    return ok(res, { driver: driver.toAdminJSON() }, 'Nothing to change.');
  }

  driver.updatedBy = req.admin._id;
  await driver.save();

  void activityLog.recordAudit({
    action: AUDIT_ACTION.DRIVER_UPDATED,
    admin: req.admin,
    req,
    targetType: 'driver',
    targetId: driver._id,
    targetLabel: `${driver.fullName} (${driver.driverId})`,
    changes,
  });

  logger.info(
    `Driver ${driver.driverId} updated by ${req.admin.username}: ${Object.keys(changes).join(', ')}`
  );

  await driver.populate('assignedVehicleId', 'name registrationNumber availabilityStatus');
  return ok(res, { driver: driver.toAdminJSON() }, 'Changes saved.');
});

// --- PATCH /admin/drivers/:id/status ----------------------------------------

const updateStatus = asyncHandler(async (req, res) => {
  const driver = await findDriverOr404(req.params.id);
  const { status } = req.body;

  const previous = driver.status;
  driver.status = status;
  driver.updatedBy = req.admin._id;
  await driver.save();

  void activityLog.recordAudit({
    action: AUDIT_ACTION.DRIVER_STATUS_CHANGED,
    admin: req.admin,
    req,
    targetType: 'driver',
    targetId: driver._id,
    targetLabel: `${driver.fullName} (${driver.driverId})`,
    changes: { status: { from: previous, to: status } },
  });

  await driver.populate('assignedVehicleId', 'name registrationNumber availabilityStatus');
  return ok(res, { driver: driver.toAdminJSON() }, 'Status updated.');
});

// --- DELETE /admin/drivers/:id ----------------------------------------------

/**
 * Removes a driver from the roster.
 *
 * Bookings are untouched, and that is deliberate: `Booking.driver` holds a
 * snapshot of who drove, so a completed trip still names its driver after the
 * roster entry is gone. Deleting the record does not rewrite history.
 */
const deleteDriver = asyncHandler(async (req, res) => {
  const driver = await findDriverOr404(req.params.id);

  const snapshot = {
    driverId: driver.driverId,
    fullName: driver.fullName,
    licenceNumber: driver.licenceNumber,
    status: driver.status,
  };

  await driver.deleteOne();

  void activityLog.recordAudit({
    action: AUDIT_ACTION.DRIVER_DELETED,
    admin: req.admin,
    req,
    targetType: 'driver',
    targetId: req.params.id,
    targetLabel: `${snapshot.fullName} (${snapshot.driverId})`,
    changes: snapshot,
  });

  logger.info(`Driver ${snapshot.driverId} deleted by ${req.admin.username}`);

  return ok(res, { deleted: true, id: req.params.id }, 'Driver deleted.');
});

module.exports = {
  listDrivers,
  getSummary,
  getOptions,
  getDriver,
  createDriver,
  updateDriver,
  updateStatus,
  deleteDriver,
};
