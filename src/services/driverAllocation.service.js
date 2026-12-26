'use strict';

const mongoose = require('mongoose');

const Booking = require('../models/Booking');
const Driver = require('../models/Driver');
const ApiError = require('../utils/ApiError');
const logger = require('../config/logger');
const notificationService = require('./notification.service');
const emailProvider = require('./email.provider');
const emailTemplate = require('./emailTemplate.service');
const { DRIVER_STATUS } = require('../constants/driver');
const {
  BOOKING_STATUS,
  BOOKING_STATUS_TRANSITIONS,
  TERMINAL_STATUSES,
} = require('../constants/domain');

/**
 * Putting a driver on a booking, and taking them off again.
 *
 * Why this is a service of its own rather than a branch of `changeStatus`
 * --------------------------------------------------------------------------
 * `changeStatus` moves one field through a transition map. An allocation writes
 * a snapshot, may move the status by two hops, must not let one driver be
 * promised to two overlapping hires, and ends in a text message to the
 * customer. Folding that into the status endpoint would mean a panel could
 * reach `Driver Assigned` with no driver attached - which is the one state the
 * customer app cannot render honestly, because it would say a driver is on the
 * way without being able to name them.
 *
 * So the status change is a *consequence* of the allocation here, never the
 * other way round.
 */

/** Loads a roster entry, or 404s. */
async function findDriverOr404(driverId) {
  if (!mongoose.isValidObjectId(driverId)) {
    throw ApiError.notFound('That driver is not on the roster.', 'DRIVER_NOT_FOUND');
  }

  const driver = await Driver.findById(driverId).populate(
    'assignedVehicleId',
    'name registrationNumber'
  );

  if (!driver) {
    throw ApiError.notFound('That driver is not on the roster.', 'DRIVER_NOT_FOUND');
  }

  return driver;
}

/**
 * Refuses a driver who must not be dispatched.
 *
 * An expired licence is a refusal and not a warning: putting that driver on a
 * booking is the panel's record that the operator sent them out, and no amount
 * of banner would make that safe to wave through.
 */
function assertDriverAllocatable(driver) {
  if (!driver.isActive) {
    throw ApiError.conflict(
      `${driver.fullName} is no longer an active driver.`,
      'DRIVER_NOT_ACTIVE',
      { driverId: driver._id.toString() }
    );
  }

  if (driver.status === DRIVER_STATUS.SUSPENDED) {
    throw ApiError.conflict(
      `${driver.fullName} is suspended and cannot be allocated.`,
      'DRIVER_SUSPENDED',
      { status: driver.status }
    );
  }

  if (driver.isLicenceExpired) {
    throw ApiError.conflict(
      `${driver.fullName}'s licence expired on ` +
        `${new Date(driver.licenceExpiryDate).toLocaleDateString('en-GB')}. ` +
        'Renew it on the driver record before allocating them.',
      'DRIVER_LICENCE_EXPIRED',
      { licenceExpiryDate: driver.licenceExpiryDate }
    );
  }
}

/** Refuses a booking nothing can be allocated to. */
function assertBookingAllocatable(booking) {
  if (TERMINAL_STATUSES.includes(booking.bookingStatus)) {
    throw ApiError.conflict(
      `Booking ${booking.bookingCode} is ${booking.bookingStatus}, so a driver cannot be allocated to it.`,
      'BOOKING_NOT_ALLOCATABLE',
      { bookingStatus: booking.bookingStatus }
    );
  }
}

/**
 * The other live bookings this driver is already committed to over a period.
 *
 * Day-level, matching how a hire holds a vehicle: a driver handing a car back
 * on the 15th can take another out on the 15th, so the comparison excludes the
 * touching endpoints. A booking with no hire period - a legacy trip - is
 * ignored, because there is no span to overlap.
 */
async function conflictingBookings({ driverId, startAt, endAt, ignoreBookingId = null }) {
  if (!startAt || !endAt) return [];

  const query = {
    'driver.driverId': driverId,
    bookingStatus: { $nin: TERMINAL_STATUSES },
    'hire.startAt': { $lt: new Date(endAt) },
    'hire.endAt': { $gt: new Date(startAt) },
  };

  if (ignoreBookingId) query._id = { $ne: ignoreBookingId };

  return Booking.find(query)
    .select('bookingCode hire.startAt hire.endAt')
    .sort({ 'hire.startAt': 1 })
    .limit(10);
}

/**
 * Which drivers could take this booking.
 *
 * Computed here rather than left to the panel to filter, because "free" depends
 * on the booking's own dates and the panel has no way to ask the bookings
 * collection that question. Everyone active is returned either way, each marked
 * with why they are or are not available - a list that silently omitted the
 * busy drivers would leave an operator wondering where somebody went.
 */
async function availableDrivers(booking) {
  const drivers = await Driver.find({ isActive: true })
    .populate('assignedVehicleId', 'name registrationNumber availabilityStatus')
    .sort({ status: 1, fullName: 1 });

  const startAt = booking.hire?.startAt || null;
  const endAt = booking.hire?.endAt || null;

  /** Driver id -> the booking code that already has them over this period. */
  const busyWith = new Map();

  if (startAt && endAt) {
    const clashes = await Booking.find({
      'driver.driverId': { $in: drivers.map((driver) => driver._id) },
      _id: { $ne: booking._id },
      bookingStatus: { $nin: TERMINAL_STATUSES },
      'hire.startAt': { $lt: new Date(endAt) },
      'hire.endAt': { $gt: new Date(startAt) },
    }).select('driver.driverId bookingCode');

    for (const clash of clashes) {
      const id = clash.driver?.driverId?.toString();
      if (id && !busyWith.has(id)) busyWith.set(id, clash.bookingCode);
    }
  }

  const currentDriverId = booking.driver?.driverId?.toString() || null;

  return drivers.map((driver) => {
    const id = driver._id.toString();
    const clashWith = busyWith.get(id) || null;

    const reasons = [];
    if (driver.status === DRIVER_STATUS.SUSPENDED) reasons.push('Suspended');
    if (driver.isLicenceExpired) reasons.push('Licence expired');
    if (clashWith) reasons.push(`Already on booking ${clashWith}`);

    return {
      ...driver.toAdminJSON(),
      isAllocatedToThisBooking: id === currentDriverId,
      /** Off duty is not a refusal - an operator may be rostering ahead. */
      isAvailable: reasons.length === 0,
      unavailableReasons: reasons,
      conflictingBookingCode: clashWith || null,
    };
  });
}

/**
 * The statuses to walk through so a booking carrying a driver also *says* it
 * carries one.
 *
 * `Pending` cannot reach `Driver Assigned` in one hop (see
 * BOOKING_STATUS_TRANSITIONS), and refusing the allocation over that would make
 * the panel confirm a booking before it could dispatch it - two clicks to
 * express one decision. So the legal intermediate hop is taken automatically
 * and both appear in the status history, which is what an audit of
 * "when was this confirmed?" needs to find.
 *
 * A booking already past `Driver Assigned` is left where it is: reallocating a
 * driver to a trip in progress must not wind the status backwards.
 */
function statusPathToAssigned(current) {
  if (current === BOOKING_STATUS.DRIVER_ASSIGNED) return [];

  const direct = BOOKING_STATUS_TRANSITIONS[current] || [];
  if (direct.includes(BOOKING_STATUS.DRIVER_ASSIGNED)) {
    return [BOOKING_STATUS.DRIVER_ASSIGNED];
  }

  // One hop through Confirmed, which is the only legal route from Pending.
  if (direct.includes(BOOKING_STATUS.CONFIRMED)) {
    const next = BOOKING_STATUS_TRANSITIONS[BOOKING_STATUS.CONFIRMED] || [];
    if (next.includes(BOOKING_STATUS.DRIVER_ASSIGNED)) {
      return [BOOKING_STATUS.CONFIRMED, BOOKING_STATUS.DRIVER_ASSIGNED];
    }
  }

  // Already past dispatch (arrived, in progress). Leave the status alone.
  return [];
}

/** The snapshot written onto the booking, from a live roster entry. */
function driverSnapshot({ driver, booking, admin, note }) {
  const assignedVehicle = driver.assignedVehicleId;
  const isPopulated = Boolean(
    assignedVehicle && typeof assignedVehicle === 'object' && assignedVehicle.name
  );

  return {
    driverId: driver._id,
    driverCode: driver.driverId,
    name: driver.fullName,
    phone: driver.phone,
    photoUrl: null,
    rating: driver.rating ?? undefined,

    /**
     * The car the customer should look for.
     *
     * The booking's own vehicle wins over the driver's rostered one: a hire is
     * for a specific car, and that is the plate standing outside. The driver's
     * usual vehicle is only a fallback for a booking that never named one.
     */
    vehicleNumber:
      booking.vehicle?.registrationNumber ||
      (isPopulated ? assignedVehicle.registrationNumber : null) ||
      undefined,
    vehicleModel:
      booking.vehicle?.name ||
      booking.vehicleTypeName ||
      (isPopulated ? assignedVehicle.name : null) ||
      undefined,

    assignedAt: new Date(),
    allocatedByAdminId: admin?._id || null,
    allocatedByAdminName: admin?.username || admin?.fullName || null,
    note: note || null,

    // Filled in by the SMS and driver email attempts below.
    smsTo: null,
    smsSentAt: null,
    smsError: null,
    emailTo: null,
    emailSentAt: null,
    emailError: null,
  };
}

/**
 * Allocates a driver to a booking and tells the customer.
 *
 * The write is a compare-and-set on the status we read, for the same reason
 * `changeStatus` is: two admins allocating at the same moment must not both
 * succeed, or the second snapshot silently overwrites the first and one of the
 * two drivers turns up to a booking that no longer names them.
 *
 * The SMS is sent *after* the write and is best-effort. A text that failed is
 * recorded on the booking and visible in the panel; a text that succeeded
 * against a booking that then failed to save would be unrecallable, so the
 * order is not negotiable.
 */
async function allocateDriver({ booking, driverId, admin, note }) {
  assertBookingAllocatable(booking);

  const driver = await findDriverOr404(driverId);
  assertDriverAllocatable(driver);

  const alreadyOnThisBooking =
    booking.driver?.driverId && booking.driver.driverId.toString() === driver._id.toString();

  if (alreadyOnThisBooking) {
    throw ApiError.conflict(
      `${driver.fullName} is already allocated to booking ${booking.bookingCode}.`,
      'DRIVER_ALREADY_ALLOCATED',
      { driverId: driver._id.toString() }
    );
  }

  const clashes = await conflictingBookings({
    driverId: driver._id,
    startAt: booking.hire?.startAt,
    endAt: booking.hire?.endAt,
    ignoreBookingId: booking._id,
  });

  if (clashes.length) {
    throw ApiError.conflict(
      `${driver.fullName} is already on booking ${clashes
        .map((clash) => clash.bookingCode)
        .join(', ')} over these dates. Choose another driver.`,
      'DRIVER_DOUBLE_BOOKED',
      { bookingCodes: clashes.map((clash) => clash.bookingCode) }
    );
  }

  const previousStatus = booking.bookingStatus;
  const previousDriverName = booking.driver?.name || null;
  const snapshot = driverSnapshot({ driver, booking, admin, note });
  const path = statusPathToAssigned(previousStatus);
  const now = snapshot.assignedAt;

  const history = [
    ...path.map((status, index) => ({
      status,
      // Spaced a millisecond apart so the two hops sort in the order they ran.
      at: new Date(now.getTime() + index),
      byRole: 'admin',
      byId: admin?._id?.toString() || null,
      note:
        status === BOOKING_STATUS.DRIVER_ASSIGNED
          ? `${driver.fullName} (${driver.driverId}) allocated by ${
              admin?.username || 'an admin'
            }.`
          : `Confirmed automatically when a driver was allocated.`,
    })),
  ];

  const update = {
    $set: { driver: snapshot },
  };

  if (path.length) {
    update.$set.bookingStatus = path[path.length - 1];
    update.$push = { statusHistory: { $each: history } };
  } else {
    // Reallocation on a booking already past dispatch: no status move, but the
    // change still belongs in the trail.
    update.$push = {
      statusHistory: {
        status: previousStatus,
        at: now,
        byRole: 'admin',
        byId: admin?._id?.toString() || null,
        note: `Driver changed to ${driver.fullName} (${driver.driverId}) by ${
          admin?.username || 'an admin'
        }.`,
      },
    };
  }

  const updated = await Booking.findOneAndUpdate(
    { _id: booking._id, bookingStatus: previousStatus },
    update,
    { new: true }
  );

  if (!updated) {
    const fresh = await Booking.findById(booking._id).select('bookingStatus');
    throw ApiError.conflict(
      fresh
        ? `This booking moved to "${fresh.bookingStatus}" while you were allocating a driver. Refresh and try again.`
        : 'This booking no longer exists.',
      'BOOKING_STATE_CHANGED',
      { bookingStatus: fresh?.bookingStatus || null }
    );
  }

  logger.info(
    `Booking ${updated.bookingCode}: driver ${driver.driverId} (${driver.fullName}) allocated by ` +
      `${admin?.username || 'admin'}` +
      `${previousDriverName ? ` - replaced ${previousDriverName}` : ''}` +
      `${path.length ? `, status ${previousStatus} -> ${updated.bookingStatus}` : ''}`
  );

  return { booking: updated, driver, previousStatus, previousDriverName };
}

/**
 * Sends the customer the driver's details, and records what happened.
 *
 * Split out from `allocateDriver` so the allocation is already durable before
 * anything is sent, and so the result of the send can be written back without
 * the booking write depending on it. Never throws: a failed text is a recorded
 * fact, not a reason to refuse an allocation the operator has already made.
 */
async function notifyCustomerOfAllocation(booking) {
  let record = null;

  try {
    record = await notificationService.notifyBooking('driverAssigned', booking);
  } catch (err) {
    logger.warn(
      `Driver-allocation notification for ${booking.bookingCode} failed: ${err.message}`
    );
  }

  /**
   * The notification row is where `deliverSms` wrote the outcome, so it is read
   * back rather than the SMS being sent a second time from here. A booking with
   * no row (persistence failed) simply records nothing.
   */
  try {
    await Booking.updateOne(
      { _id: booking._id },
      {
        $set: {
          'driver.smsTo': record?.smsTo || booking.customerPhone || null,
          'driver.smsSentAt': record?.smsSentAt || null,
          'driver.smsError': record?.smsError || (record ? null : 'Notification not persisted.'),
        },
      }
    );
  } catch (err) {
    logger.warn(`Could not record driver SMS outcome on ${booking.bookingCode}: ${err.message}`);
  }

  return record;
}

/**
 * Emails the allocated driver the trip details and Google Maps directions
 * from pickup ("From") to drop ("To"). Best-effort and never throws.
 */
async function notifyDriverOfAllocation(booking, driver) {
  const to = String(driver?.email || '').trim().toLowerCase();

  if (!to) {
    const error = 'Driver has no email address on file.';
    try {
      await Booking.updateOne(
        { _id: booking._id },
        {
          $set: {
            'driver.emailTo': null,
            'driver.emailSentAt': null,
            'driver.emailError': error,
          },
        }
      );
    } catch (err) {
      logger.warn(`Could not record driver email outcome on ${booking.bookingCode}: ${err.message}`);
    }
    return { sent: false, to: null, skipped: true, error };
  }

  let sent = false;
  let sentAt = null;
  let error = null;

  try {
    const { subject, text, html, attachments } = emailTemplate.driverAllocatedEmail({
      booking,
      driver,
    });
    await emailProvider.sendEmail({ to, subject, text, html, attachments });
    sent = true;
    sentAt = new Date();
  } catch (err) {
    error = String(err.message || err).slice(0, 300);
    logger.warn(
      `Driver allocation email for ${booking.bookingCode} to ${to} failed: ${error}`
    );
  }

  try {
    await Booking.updateOne(
      { _id: booking._id },
      {
        $set: {
          'driver.emailTo': to,
          'driver.emailSentAt': sentAt,
          'driver.emailError': error,
        },
      }
    );
  } catch (err) {
    logger.warn(`Could not record driver email outcome on ${booking.bookingCode}: ${err.message}`);
  }

  return { sent, to, skipped: false, error };
}

/**
 * Takes the driver off a booking.
 *
 * The status is wound back to `Confirmed` when it was `Driver Assigned`, because
 * that status is a promise the booking can no longer keep. A booking further
 * along - the driver has arrived, the trip is running - keeps its status: the
 * car went out, and rewriting history to say otherwise would be a lie the
 * timeline would then have to explain.
 */
async function releaseDriver({ booking, admin, reason }) {
  if (!booking.isDriverAllocated) {
    throw ApiError.conflict(
      `Booking ${booking.bookingCode} has no driver allocated.`,
      'DRIVER_NOT_ALLOCATED'
    );
  }

  const previousStatus = booking.bookingStatus;
  const releasedName = booking.driver.name || 'The driver';
  const windBack = previousStatus === BOOKING_STATUS.DRIVER_ASSIGNED;
  const now = new Date();

  const update = {
    $set: { driver: null },
    $push: {
      statusHistory: {
        status: windBack ? BOOKING_STATUS.CONFIRMED : previousStatus,
        at: now,
        byRole: 'admin',
        byId: admin?._id?.toString() || null,
        note: `${releasedName} removed by ${admin?.username || 'an admin'}${
          reason ? `: ${reason}` : '.'
        }`,
      },
    },
  };

  if (windBack) update.$set.bookingStatus = BOOKING_STATUS.CONFIRMED;

  const updated = await Booking.findOneAndUpdate(
    { _id: booking._id, bookingStatus: previousStatus },
    update,
    { new: true }
  );

  if (!updated) {
    const fresh = await Booking.findById(booking._id).select('bookingStatus');
    throw ApiError.conflict(
      fresh
        ? `This booking moved to "${fresh.bookingStatus}" while you were working on it. Refresh and try again.`
        : 'This booking no longer exists.',
      'BOOKING_STATE_CHANGED',
      { bookingStatus: fresh?.bookingStatus || null }
    );
  }

  logger.info(
    `Booking ${updated.bookingCode}: ${releasedName} released by ${admin?.username || 'admin'}` +
      `${windBack ? `, status ${previousStatus} -> ${updated.bookingStatus}` : ''}`
  );

  return { booking: updated, previousStatus, releasedName };
}

module.exports = {
  allocateDriver,
  releaseDriver,
  notifyCustomerOfAllocation,
  notifyDriverOfAllocation,
  availableDrivers,
  conflictingBookings,
  findDriverOr404,
  assertDriverAllocatable,
  assertBookingAllocatable,
  statusPathToAssigned,
  driverSnapshot,
};
