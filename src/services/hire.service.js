'use strict';

const mongoose = require('mongoose');

const Vehicle = require('../models/Vehicle');
const VehicleHold = require('../models/VehicleHold');
const Booking = require('../models/Booking');
const ApiError = require('../utils/ApiError');
const logger = require('../config/logger');
const {
  BOOKING_TYPE,
  HIRE_LIMITS,
  TERMINAL_STATUSES,
} = require('../constants/domain');
const { AVAILABILITY_STATUS, VEHICLE_CATEGORY_LABELS } = require('../constants/vehicle');
const { toPublicUrl, toPublicUrls } = require('../utils/media');

/**
 * Vehicle hire: what a period costs, whether a car is free for it, and keeping
 * the fleet's availability honest.
 *
 * The money and the locking live together here because they are two halves of
 * one answer. A quote that says a car is free and a claim that then fails would
 * be worse than either on its own, so both read the same holds and apply the
 * same day arithmetic.
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Whole currency units, the way fare.service rounds a fare. */
function roundMoney(value) {
  return Math.round(value);
}

/**
 * Billable days for a period.
 *
 * Any meaningful part of a day is a day, and a hire is never less than one:
 * picking a car up at 09:00 and returning it at 18:00 the same day is a day's
 * hire, and 09:00 on the 12th to 18:00 on the 15th is four. That is the
 * ordinary rental convention, and it is the one the stored `hire.days` records
 * so the total can always be re-derived from what the customer was shown.
 *
 * The grace window is why this is not a bare `Math.ceil`. Without it a period
 * one millisecond over three days bills as four, which is not a hypothetical:
 * a client that computes "three days from now" evaluates its two ends a few
 * milliseconds apart, and a customer handing the keys back a few minutes late
 * would be charged a whole extra day. Both are billing disputes waiting to
 * happen, and a short tolerance costs far less than either.
 */
function billableDays(startAt, endAt) {
  const start = startAt instanceof Date ? startAt : new Date(startAt);
  const end = endAt instanceof Date ? endAt : new Date(endAt);

  const elapsed = end.getTime() - start.getTime();
  if (!Number.isFinite(elapsed)) return 0;

  const graceMs = HIRE_LIMITS.DAY_ROUNDING_GRACE_MINUTES * 60 * 1000;
  // The overshoot is forgiven, then whatever is left rounds up as usual.
  const chargeable = Math.max(0, elapsed - graceMs);

  return Math.max(HIRE_LIMITS.MIN_DAYS, Math.ceil(chargeable / MS_PER_DAY));
}

/**
 * Rejects a period that is backwards, too long, or too far out.
 *
 * The validator checks the same things on the request body; this is the check
 * that also protects the admin paths and anything else that creates a hire, so
 * the rule cannot be bypassed by a route that forgot the schema.
 */
function assertPeriodSane(startAt, endAt) {
  const start = startAt instanceof Date ? startAt : new Date(startAt);
  const end = endAt instanceof Date ? endAt : new Date(endAt);

  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw ApiError.badRequest('Enter a valid start and end date.', 'HIRE_PERIOD_INVALID');
  }

  if (end.getTime() <= start.getTime()) {
    throw ApiError.badRequest(
      'The return date must be after the pickup date.',
      'HIRE_PERIOD_INVALID',
      { field: 'endAt' }
    );
  }

  const graceMs = HIRE_LIMITS.START_GRACE_MINUTES * 60 * 1000;
  if (start.getTime() < Date.now() - graceMs) {
    throw ApiError.badRequest(
      'The pickup date cannot be in the past.',
      'HIRE_PERIOD_IN_PAST',
      { field: 'startAt' }
    );
  }

  const days = billableDays(start, end);

  if (days > HIRE_LIMITS.MAX_DAYS) {
    throw ApiError.badRequest(
      `A hire can run for at most ${HIRE_LIMITS.MAX_DAYS} days. This one is ${days}.`,
      'HIRE_TOO_LONG',
      { maxDays: HIRE_LIMITS.MAX_DAYS, days }
    );
  }

  const advanceDays = (start.getTime() - Date.now()) / MS_PER_DAY;
  if (advanceDays > HIRE_LIMITS.MAX_ADVANCE_DAYS) {
    throw ApiError.badRequest(
      `A hire can be booked at most ${HIRE_LIMITS.MAX_ADVANCE_DAYS} days ahead.`,
      'HIRE_TOO_FAR_AHEAD',
      { maxAdvanceDays: HIRE_LIMITS.MAX_ADVANCE_DAYS }
    );
  }

  return { start, end, days };
}

/** Loads a vehicle, or 404s. */
async function findVehicleOr404(vehicleId) {
  if (!mongoose.isValidObjectId(vehicleId)) {
    throw ApiError.notFound('That vehicle is not available.', 'VEHICLE_NOT_FOUND');
  }

  const vehicle = await Vehicle.findById(vehicleId).populate('vehicleTypeId', 'name code');
  if (!vehicle) {
    throw ApiError.notFound('That vehicle is not available.', 'VEHICLE_NOT_FOUND');
  }
  return vehicle;
}

/**
 * Refuses a vehicle a customer must not be able to hire.
 *
 * `isActive` is the admin's "hide this from the app" switch, and
 * `under_maintenance` means it is off the road - neither is a question about
 * dates, so both are refused before the calendar is consulted. A vehicle marked
 * `booked` is *not* refused here: that flag says the car is committed to
 * somebody at some point, and whether it is free on these particular dates is
 * exactly what the holds decide.
 */
function assertVehicleHireable(vehicle) {
  if (!vehicle.isActive) {
    throw ApiError.notFound('That vehicle is not available.', 'VEHICLE_NOT_AVAILABLE');
  }

  if (vehicle.availabilityStatus === AVAILABILITY_STATUS.UNDER_MAINTENANCE) {
    throw ApiError.conflict(
      `${vehicle.name} is under maintenance and cannot be booked right now.`,
      'VEHICLE_UNDER_MAINTENANCE',
      { availabilityStatus: vehicle.availabilityStatus }
    );
  }

  if (!Number.isFinite(vehicle.pricePerDay) || vehicle.pricePerDay <= 0) {
    throw ApiError.conflict(
      `${vehicle.name} has no daily rate set, so it cannot be priced. Please choose another vehicle.`,
      'VEHICLE_NOT_PRICED',
      { vehicleId: vehicle._id.toString() }
    );
  }
}

/** The days in a period that some other booking already holds. */
async function conflictingDays(vehicleId, startAt, endAt, { ignoreBookingId } = {}) {
  const days = VehicleHold.dayKeysFor(startAt, endAt);
  if (!days.length) return [];

  const query = { vehicleId, day: { $in: days } };
  if (ignoreBookingId) query.bookingId = { $ne: ignoreBookingId };

  const held = await VehicleHold.find(query).select('day bookingCode').sort({ day: 1 });
  return held.map((hold) => ({ day: hold.day, bookingCode: hold.bookingCode || null }));
}

/**
 * Prices a hire, and says whether the car is actually free for it.
 *
 * Deliberately returns availability alongside the money rather than throwing on
 * a clash: this is what the quote endpoint and the date picker call, and "that
 * car is taken on the 13th" is an answer, not an error.
 */
async function quote({ vehicleId, startAt, endAt }) {
  const { start, end, days } = assertPeriodSane(startAt, endAt);
  const vehicle = await findVehicleOr404(vehicleId);
  assertVehicleHireable(vehicle);

  const dailyRate = roundMoney(vehicle.pricePerDay);
  const hireCharge = roundMoney(dailyRate * days);
  const securityDeposit = roundMoney(vehicle.securityDeposit || 0);

  const clashes = await conflictingDays(vehicle._id, start, end);

  return {
    vehicle,
    hire: {
      startAt: start,
      endAt: end,
      days,
      dailyRate,
      hireCharge,
      securityDeposit,
    },
    amountDue: hireCharge + securityDeposit,
    currency: vehicle.currency || 'INR',
    currencySymbol: vehicle.currencySymbol || '₹',
    isAvailable: clashes.length === 0,
    conflictingDays: clashes.map((clash) => clash.day),
  };
}

/**
 * The fare breakdown for a hire, in the shape every existing consumer already
 * renders.
 *
 * The hire charge goes in `baseFare` because for a hire that is exactly what it
 * is - the base charge for taking the car - and putting it there means the
 * breakdown view in the app adds up without being rewritten. The per-kilometre
 * line items stay zero: a hire is not priced by distance, and reporting a
 * distance fare of nothing is more honest than omitting the field and making
 * every client defend against a missing one.
 */
function hireFareBreakdown({ hire, currency, currencySymbol }) {
  const additionalCharges = [];

  if (hire.securityDeposit > 0) {
    additionalCharges.push({
      label: 'Security deposit (refundable)',
      amount: hire.securityDeposit,
    });
  }

  return {
    currency,
    currencySymbol,
    baseFare: hire.hireCharge,
    baseDistanceKm: 0,
    distanceFare: 0,
    timeFare: 0,
    platformFee: 0,
    additionalCharges,
    waitingCharge: 0,
    nightSurcharge: 0,
    surgeMultiplier: 1,
    subtotal: hire.hireCharge,
    minimumFareApplied: false,
    taxPercent: 0,
    taxAmount: 0,
    total: hire.hireCharge + hire.securityDeposit,
  };
}

/**
 * Takes the vehicle off the market for a period.
 *
 * This is the lock, and it runs *before* the booking is written. The unique
 * index on `(vehicleId, day)` decides who wins when two customers submit at the
 * same instant: one insert succeeds, the other comes back with a duplicate key
 * and is told which dates went. Claiming first means a booking can never exist
 * for a car that was already let - the worst possible failure here - and the
 * reverse risk, a hold with no booking, is cleaned up by the caller's rollback
 * and would only ever cost availability, not money.
 *
 * `insertMany` is ordered: false so that one taken day does not mask the others,
 * and the error reports every date that clashed rather than the first.
 */
async function claimPeriod({ vehicleId, startAt, endAt, bookingId, bookingCode, customerId }) {
  const days = VehicleHold.dayKeysFor(startAt, endAt);

  const rows = days.map((day) => ({
    vehicleId,
    day,
    bookingId,
    bookingCode: bookingCode || null,
    customerId: customerId || null,
  }));

  try {
    await VehicleHold.insertMany(rows, { ordered: false });
    return { days };
  } catch (err) {
    // Some days were taken. Drop whatever this attempt did insert, then report.
    await VehicleHold.deleteMany({ bookingId }).catch(() => {});

    if (err.code === 11000 || err.writeErrors?.length) {
      const clashes = await conflictingDays(vehicleId, startAt, endAt, {
        ignoreBookingId: bookingId,
      });
      const dates = clashes.map((clash) => clash.day);

      throw ApiError.conflict(
        dates.length
          ? `This vehicle is already booked on ${dates.join(', ')}. Please choose different dates or another vehicle.`
          : 'This vehicle was just booked for those dates. Please choose different dates or another vehicle.',
        'VEHICLE_ALREADY_BOOKED',
        { conflictingDays: dates }
      );
    }

    throw err;
  }
}

/** Puts the vehicle back on the market for a booking that is over. */
async function releasePeriod(bookingId) {
  const result = await VehicleHold.deleteMany({ bookingId });
  return result.deletedCount || 0;
}

/**
 * Recomputes one vehicle's `availabilityStatus` from its live bookings.
 *
 * The flag and the calendar answer different questions, and conflating them is
 * the easy mistake here. The holds answer "is this car free on these dates",
 * which is what a booking is checked against. This flag answers "is this car
 * committed to anybody", which is what the fleet list and the dashboard count -
 * so a car hired for next week reads as Booked today, which is what the admin
 * expects to see the moment a customer books it.
 *
 * `under_maintenance` is never overwritten. An admin put the car in the
 * workshop; a booking finishing does not take it out again.
 */
async function syncVehicleAvailability(vehicleId) {
  const vehicle = await Vehicle.findById(vehicleId);
  if (!vehicle) return null;

  if (vehicle.availabilityStatus === AVAILABILITY_STATUS.UNDER_MAINTENANCE) {
    return vehicle;
  }

  const committed = await Booking.exists({
    vehicleId,
    bookingStatus: { $nin: TERMINAL_STATUSES },
    'hire.endAt': { $gte: new Date() },
  });

  const next = committed ? AVAILABILITY_STATUS.BOOKED : AVAILABILITY_STATUS.AVAILABLE;

  if (vehicle.availabilityStatus !== next) {
    vehicle.availabilityStatus = next;
    await vehicle.save();
    logger.info(
      `Vehicle ${vehicle.registrationNumber} is now ${next} (recomputed from live bookings).`
    );
  }

  return vehicle;
}

/**
 * Which days in a window are already taken, for a date picker.
 *
 * Returns only the days, not who holds them: this is served to customers, and
 * another customer's booking code is none of their business.
 */
async function takenDays(vehicleId, from, to) {
  const days = VehicleHold.dayKeysFor(from, to);
  if (!days.length) return [];

  const held = await VehicleHold.find({ vehicleId, day: { $in: days } })
    .select('day')
    .sort({ day: 1 });

  return held.map((hold) => hold.day);
}

/**
 * Narrows a set of vehicles to those free for a whole period.
 *
 * One query for every candidate's holds rather than one per vehicle, because
 * the fleet list asks this about a whole page of vehicles at once.
 */
async function availableVehicleIds(vehicleIds, startAt, endAt) {
  const days = VehicleHold.dayKeysFor(startAt, endAt);
  if (!days.length || !vehicleIds.length) return vehicleIds;

  const held = await VehicleHold.find({
    vehicleId: { $in: vehicleIds },
    day: { $in: days },
  }).select('vehicleId');

  const taken = new Set(held.map((hold) => hold.vehicleId.toString()));
  return vehicleIds.filter((id) => !taken.has(id.toString()));
}

/**
 * The snapshot stored on a booking, from a live vehicle document.
 *
 * The whole gallery is copied, not just the cover, because the Booked Details
 * screen shows the car's photographs and a customer looking at a past hire
 * should see the car they were shown rather than whatever the admin has
 * uploaded since. Cover image first, then the admin's own sort order.
 */
function vehicleSnapshot(vehicle) {
  const images = [...(vehicle.images || [])].sort((a, b) => {
    if (Boolean(b.isPrimary) !== Boolean(a.isPrimary)) {
      return Number(Boolean(b.isPrimary)) - Number(Boolean(a.isPrimary));
    }
    return (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
  });

  return {
    name: vehicle.name,
    brand: vehicle.brand,
    model: vehicle.model,
    year: vehicle.year,
    registrationNumber: vehicle.registrationNumber,
    category: vehicle.category,
    seatingCapacity: vehicle.seatingCapacity,
    fuelType: vehicle.fuelType,
    transmission: vehicle.transmission,
    /**
     * Normalised as they are stored, not only as they are read.
     *
     * `Booking.toPublicJSON` normalises on read too, which is what repairs
     * bookings written before this - but there is no reason to keep writing a
     * host into a snapshot that outlives it. A booking from March should not
     * carry the address of a laptop.
     */
    imageUrl: toPublicUrl(vehicle.primaryImage?.url),
    imageUrls: toPublicUrls(images.map((image) => image.url)),
  };
}

/**
 * The category label to store on a hire booking.
 *
 * `vehicleTypeName` is still required on a booking and is what the dashboard
 * and the mobile app display, but a hired car need not belong to a bookable
 * category. The vehicle's own category is the sensible fallback - "SUV" reads
 * better than an empty cell.
 */
function categoryLabel(vehicle) {
  const populated = vehicle.vehicleTypeId;
  if (populated && typeof populated === 'object' && populated.name) {
    return { id: populated._id, name: populated.name, code: populated.code || null };
  }

  const category = String(vehicle.category || '');

  return {
    id: populated || null,
    /**
     * From the label map, not from capitalising the key: 'suv' is 'SUV' and
     * 'car' is 'Car', and both are three letters, so no rule derives one from
     * the other. An unrecognised value falls back to title case rather than
     * leaving the required field empty.
     */
    name:
      VEHICLE_CATEGORY_LABELS[category] ||
      (category ? category[0].toUpperCase() + category.slice(1) : 'Vehicle'),
    code: category ? category.toUpperCase() : undefined,
  };
}

module.exports = {
  billableDays,
  assertPeriodSane,
  findVehicleOr404,
  assertVehicleHireable,
  conflictingDays,
  quote,
  hireFareBreakdown,
  claimPeriod,
  releasePeriod,
  syncVehicleAvailability,
  takenDays,
  availableVehicleIds,
  vehicleSnapshot,
  categoryLabel,
  roundMoney,
  BOOKING_TYPE,
};
