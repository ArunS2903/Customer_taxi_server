'use strict';

/**
 * Enums for the driver collection: the people who drive the fleet.
 *
 * Kept apart from constants/vehicle.js because a driver is not a vehicle
 * attribute - one driver may be reassigned between cars, and a car may sit in
 * the yard with nobody rostered to it. The one place they meet is
 * `Driver.assignedVehicleId`.
 *
 * admin-travels/src/lib/driverConstants.js mirrors these for the form
 * dropdowns and the status badges.
 */

const DRIVER_STATUS = {
  AVAILABLE: 'available',
  ON_TRIP: 'on_trip',
  OFF_DUTY: 'off_duty',
  SUSPENDED: 'suspended',
};

const DRIVER_STATUS_VALUES = Object.values(DRIVER_STATUS);

/**
 * The human-readable driver reference, e.g. `DRV-0007`.
 *
 * It is deliberately separate from the Mongo `_id`: an operator reads it over
 * the phone, writes it on a roster and types it into the search box, none of
 * which is practical with a 24-character hex id. The admin may supply their
 * own - a payroll number, say - and one is generated only when they do not.
 *
 * Note for anyone reading Booking: the embedded `booking.driver.driverId` is
 * the Mongo `_id` of a driver and predates this collection. On a Driver
 * document, `driverId` is this printable code.
 */
const DRIVER_ID_PREFIX = 'DRV';

/** The Counter key that feeds generated codes. */
const DRIVER_ID_COUNTER = 'driverId';

/** Zero-padding for a generated code; it simply grows past 9999. */
const DRIVER_ID_PAD = 4;

/**
 * What an admin-supplied code may look like. Uppercase alphanumerics with
 * hyphens, because the code is normalised to uppercase and is expected to
 * survive being read aloud.
 */
const DRIVER_ID_PATTERN = /^[A-Z0-9][A-Z0-9-]{1,19}$/;

module.exports = {
  DRIVER_STATUS,
  DRIVER_STATUS_VALUES,
  DRIVER_ID_PREFIX,
  DRIVER_ID_COUNTER,
  DRIVER_ID_PAD,
  DRIVER_ID_PATTERN,
};
