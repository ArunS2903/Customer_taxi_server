'use strict';

const mongoose = require('mongoose');
const VehicleType = require('../models/VehicleType');
const FareRule = require('../models/FareRule');
const Vehicle = require('../models/Vehicle');
const ApiError = require('../utils/ApiError');
const asyncHandler = require('../utils/asyncHandler');
const { ok, paginated } = require('../utils/ApiResponse');
const { AVAILABILITY_STATUS } = require('../constants/vehicle');
const { toPublicUrl } = require('../utils/media');
const hireService = require('../services/hire.service');

/**
 * Fields the customer app never reads, left out of every query here.
 *
 * Not a micro-optimisation: `description` and `notes` are free text an operator
 * can fill with paragraphs, and `/vehicles/types` loads *every* vehicle to
 * build its gallery. Excluding them keeps that response a predictable size as
 * the fleet grows, and none of it can leak because it was never fetched.
 */
const CUSTOMER_HIDDEN_FIELDS =
  '-notes -createdBy -updatedBy -registrationExpiryDate -insuranceExpiryDate';

/**
 * How long a client may reuse a response.
 *
 * The fleet and its photos change when an operator edits them, which is rare,
 * so a short TTL costs nothing and makes a back-navigation instant for any
 * client that honours it (the admin panel's browser does; Dio does not, which
 * is why the app also caches in memory). Availability gets the shortest window
 * of the three, because it is the one answer that goes stale on its own - and
 * no booking is ever taken on the strength of it: `POST /bookings/quote`
 * re-checks immediately before the customer commits.
 */
function cacheFor(res, seconds) {
  res.set('Cache-Control', `public, max-age=${seconds}, stale-while-revalidate=${seconds * 2}`);
}

/** The cover photo of a vehicle document, as a client-resolvable URL. */
function coverUrlOf(vehicle) {
  if (!vehicle?.images?.length) return null;
  const cover = vehicle.images.find((image) => image.isPrimary) || vehicle.images[0];
  return toPublicUrl(cover?.url);
}

/**
 * GET /vehicles/types
 *
 * The catalogue, without prices for any specific route. Each entry carries the
 * *rate card* (per-km rate, base fare, minimum fare) so the client can show
 * "from X per km" on a browse screen, but never a trip total - a trip total
 * only exists once a route does, and comes from POST /fares/estimate.
 *
 * The app holds no prices of its own; everything below is admin-configured.
<<<<<<< HEAD
 *
 * Fleet additions
 * ---------------
 * `fleet` and `gallery` were added for the admin panel's vehicle module. They
 * are ADDITIVE: every key this endpoint returned before is still present and
 * unchanged, so the existing Flutter client keeps parsing it as it always did
 * and simply ignores the new ones. `gallery` is what lets the app show the
 * photographs the admin uploaded.
=======
>>>>>>> origin/main
 */
const listVehicleTypes = asyncHandler(async (req, res) => {
  const vehicleTypes = await VehicleType.find({ isActive: true }).sort({ sortOrder: 1, name: 1 });

  const now = new Date();
  const typeIds = vehicleTypes.map((v) => v._id);

  const [rules, vehicles] = await Promise.all([
    FareRule.find({
      vehicleTypeId: { $in: typeIds },
      isActive: true,
      effectiveFrom: { $lte: now },
    }).sort({ effectiveFrom: -1 }),

    // Only active vehicles; an inactive one is hidden from the app entirely.
    Vehicle.find({ vehicleTypeId: { $in: typeIds }, isActive: true })
      .select(`${CUSTOMER_HIDDEN_FIELDS} -description -features`)
      .sort({ pricePerDay: 1, name: 1 }),
  ]);

  // Newest-first sort means the first rule seen per vehicle is the current one.
  const ruleByVehicle = new Map();
  for (const rule of rules) {
    const key = rule.vehicleTypeId.toString();
    if (!ruleByVehicle.has(key)) ruleByVehicle.set(key, rule);
  }

  const fleetByType = new Map();
  for (const vehicle of vehicles) {
    const key = vehicle.vehicleTypeId.toString();
    if (!fleetByType.has(key)) fleetByType.set(key, []);
    fleetByType.get(key).push(vehicle);
  }

  const items = vehicleTypes.map((vehicle) => {
    const rule = ruleByVehicle.get(vehicle._id.toString());
    const fleet = fleetByType.get(vehicle._id.toString()) || [];
    const available = fleet.filter(
      (car) => car.availabilityStatus === AVAILABILITY_STATUS.AVAILABLE
    );

    /**
     * Every photo across this category's vehicles, cover images first, so a
     * category screen has something to show even though the photographs
     * belong to individual cars.
     */
    const gallery = fleet
      .flatMap((car) =>
        (car.images || []).map((image) => ({
          url: toPublicUrl(image.url),
          isPrimary: Boolean(image.isPrimary),
          vehicleId: car._id.toString(),
          vehicleName: car.name,
        }))
      )
      .filter((image) => Boolean(image.url))
      .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary))
      .slice(0, 12);

    return {
      ...vehicle.toPublicJSON(),
      // Listed but not bookable when the admin has not priced it yet.
      isBookable: Boolean(rule),
      rateCard: rule
        ? {
            currency: rule.currency,
            currencySymbol: rule.currencySymbol,
            baseFare: rule.baseFare,
            baseDistanceKm: rule.baseDistanceKm,
            perKmRate: rule.perKmRate,
            perMinuteRate: rule.perMinuteRate,
            minimumFare: rule.minimumFare,
            waitingChargePerMinute: rule.waitingChargePerMinute,
            freeWaitingMinutes: rule.freeWaitingMinutes,
            taxPercent: rule.taxPercent,
            surgeMultiplier: rule.surgeMultiplier,
            cancellationFee: rule.cancellationFee,
            freeCancellationMinutes: rule.freeCancellationMinutes,
          }
        : null,

      // --- Additive: the fleet behind this category ---------------------
      fleet: {
        total: fleet.length,
        available: available.length,
        // "from" price for a browse screen, null when no car is priced.
        fromPricePerDay: fleet.length
          ? Math.min(...fleet.map((car) => car.pricePerDay))
          : null,
        currencySymbol: fleet[0]?.currencySymbol || rule?.currencySymbol || '₹',
      },
      gallery,
      // The cover image of the cheapest available car, for a list thumbnail.
      coverImageUrl:
        coverUrlOf(available[0]) || coverUrlOf(fleet[0]) || toPublicUrl(vehicle.imageUrl),
    };
  });

  cacheFor(res, 60);
  return ok(res, { items, total: items.length });
});

/**
 * GET /vehicles
 *
 * The fleet itself: individual vehicles with their photographs, for a customer
 * app screen that browses actual cars rather than categories.
 *
 * A new endpoint rather than a change to an existing one, so nothing the
 * Flutter client already calls is affected. Inactive vehicles are never
 * returned, and the payload is Vehicle.toPublicJSON() - no storage keys, no
 * insurance dates, no internal notes.
 */
const listVehicles = asyncHandler(async (req, res) => {
  const {
    page,
    limit,
    category,
    vehicleTypeId,
    availableOnly,
    availableFrom,
    availableTo,
    sortBy,
    sortDir,
  } = req.query;

  const query = { isActive: true };
  if (category) query.category = category;
  if (vehicleTypeId) query.vehicleTypeId = vehicleTypeId;

  /**
   * `availableOnly` filters on the vehicle's own flag, which answers "is this
   * car committed to anybody" - a car hired for next month is Booked by it.
   * That is the wrong question for someone shopping for next week, so when a
   * period is given the flag is skipped and the holds are consulted instead.
   * Vehicles in the workshop are excluded either way: no date changes that.
   */
  const hasPeriod = Boolean(availableFrom && availableTo);

  if (hasPeriod) {
    query.availabilityStatus = { $ne: AVAILABILITY_STATUS.UNDER_MAINTENANCE };
  } else if (availableOnly) {
    query.availabilityStatus = AVAILABILITY_STATUS.AVAILABLE;
  }

  const sort = { [sortBy]: sortDir === 'asc' ? 1 : -1 };

  /**
   * Without a period this is one page and one count, as before.
   *
   * With a period the filtering cannot be done in the query - free-ness lives
   * in another collection - so the candidates are narrowed first and only the
   * free ones are paged. The candidate set is capped: a fleet large enough for
   * that cap to bite needs the holds denormalised onto the vehicle, and
   * silently returning a wrong page would be worse than a documented ceiling.
   */
  if (!hasPeriod) {
    const [items, total] = await Promise.all([
      Vehicle.find(query)
        .select(CUSTOMER_HIDDEN_FIELDS)
        .sort(sort)
        .skip((page - 1) * limit)
        .limit(limit),
      Vehicle.countDocuments(query),
    ]);

    cacheFor(res, 60);
    return paginated(
      res,
      items.map((vehicle) => vehicle.toPublicJSON()),
      { page, limit, total }
    );
  }

  hireService.assertPeriodSane(availableFrom, availableTo);

  const CANDIDATE_CAP = 500;
  const candidates = await Vehicle.find(query)
    .select(CUSTOMER_HIDDEN_FIELDS)
    .sort(sort)
    .limit(CANDIDATE_CAP);

  const freeIds = new Set(
    (
      await hireService.availableVehicleIds(
        candidates.map((vehicle) => vehicle._id),
        availableFrom,
        availableTo
      )
    ).map((id) => id.toString())
  );

  const free = candidates.filter((vehicle) => freeIds.has(vehicle._id.toString()));
  const pageItems = free.slice((page - 1) * limit, page * limit);

  // Shorter than the undated list: this answer depends on other customers'
  // bookings, so it goes stale on its own.
  cacheFor(res, 30);
  return paginated(
    res,
    pageItems.map((vehicle) => ({
      ...vehicle.toPublicJSON(),
      // Unambiguous for the dates asked about, whatever the stored flag says.
      isAvailableForPeriod: true,
    })),
    { page, limit, total: free.length }
  );
});

/**
 * GET /vehicles/:vehicleId/availability
 *
 * Which days in a window are already taken, so a date picker can grey them out
 * before the customer chooses a period and is told no.
 *
 * Returns the days only. Who holds them is another customer's business.
 */
const getVehicleAvailability = asyncHandler(async (req, res) => {
  const { vehicleId } = req.params;

  if (!mongoose.isValidObjectId(vehicleId)) {
    throw ApiError.notFound('Vehicle not found.', 'VEHICLE_NOT_FOUND');
  }

  /**
   * Only the two fields this endpoint reports about the vehicle itself. The
   * photos and the description are a wasted payload here - the date picker that
   * calls this already has them from the details screen.
   */
  const vehicle = await Vehicle.findOne({ _id: vehicleId, isActive: true }).select(
    'availabilityStatus pricePerDay securityDeposit currencySymbol'
  );
  if (!vehicle) {
    throw ApiError.notFound('Vehicle not found.', 'VEHICLE_NOT_FOUND');
  }

  const from = req.query.from ? new Date(req.query.from) : new Date();
  const to = req.query.to
    ? new Date(req.query.to)
    : new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);

  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    throw ApiError.badRequest('Enter a valid date range.', 'INVALID_DATE_RANGE');
  }

  const takenDays = await hireService.takenDays(vehicle._id, from, to);

  cacheFor(res, 15);
  return ok(
    res,
    {
      vehicleId: vehicle._id.toString(),
      from,
      to,
      takenDays,
      underMaintenance:
        vehicle.availabilityStatus === AVAILABILITY_STATUS.UNDER_MAINTENANCE,
      pricePerDay: vehicle.pricePerDay,
      securityDeposit: vehicle.securityDeposit || 0,
      currencySymbol: vehicle.currencySymbol || '₹',
    },
    'OK'
  );
});

/**
 * GET /vehicles/:vehicleId
 *
 * One vehicle with its full photo set. Declared after /vehicles/types in the
 * router, so "types" is never read as an id.
 */
const getVehicle = asyncHandler(async (req, res) => {
  const { vehicleId } = req.params;

  if (!mongoose.isValidObjectId(vehicleId)) {
    throw ApiError.notFound('Vehicle not found.', 'VEHICLE_NOT_FOUND');
  }

  const vehicle = await Vehicle.findOne({ _id: vehicleId, isActive: true }).select(
    CUSTOMER_HIDDEN_FIELDS
  );

  if (!vehicle) {
    // An inactive vehicle reports as missing rather than as hidden, so this
    // cannot be used to enumerate the fleet the admin has withdrawn.
    throw ApiError.notFound('Vehicle not found.', 'VEHICLE_NOT_FOUND');
  }

  cacheFor(res, 60);
  return ok(res, { vehicle: vehicle.toPublicJSON() }, 'OK');
});

module.exports = { listVehicleTypes, listVehicles, getVehicle, getVehicleAvailability };
