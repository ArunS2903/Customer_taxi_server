'use strict';

const mongoose = require('mongoose');

/**
 * One vehicle, held for one calendar day, by one booking.
 *
 * Why a separate collection instead of querying bookings for overlaps
 * -------------------------------------------------------------------
 * "Is this car free from the 12th to the 15th?" can be answered by scanning
 * bookings for an overlapping range. What that *cannot* do is stop two
 * customers booking the same car at the same moment: both requests read "free",
 * both write, and the car is let twice. The window is small and it will
 * eventually be hit, because people tap at the same time on purpose when a
 * popular car is nearly gone.
 *
 * A range overlap cannot be expressed as a unique index. One day can. So a hire
 * claims a row per day of its period and the unique index on
 * `(vehicleId, day)` does the arbitration: the second insert fails with a
 * duplicate key, and MongoDB guarantees exactly one winner without needing a
 * transaction. That matters because transactions require a replica set, and
 * this project also runs against a standalone mongod in development - a
 * correctness guarantee that only holds in production is not one.
 *
 * It pays for itself twice over: "which dates are taken" becomes a single
 * indexed read rather than a range scan over bookings, which is what the
 * availability calendar and the date picker need.
 *
 * Day granularity is deliberate. A car returned on the 15th is not re-let on
 * the 15th, so two hires never share a day, and an index on whole days needs no
 * clock arithmetic to be correct.
 */
const vehicleHoldSchema = new mongoose.Schema(
  {
    vehicleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Vehicle',
      required: true,
    },

    /**
     * `YYYY-MM-DD` in the server's own timezone, not UTC.
     *
     * A string rather than a Date because the unique index must compare whole
     * days, and a Date carries a time that would make two rows for the same day
     * distinct. Server-local rather than UTC so that "the 12th" means the 12th
     * to the operator reading the panel - the dashboard's day boundaries are
     * server-local too, and one of the two had to be picked consistently.
     */
    day: {
      type: String,
      required: true,
      match: [/^\d{4}-\d{2}-\d{2}$/, 'A hold day must be formatted YYYY-MM-DD.'],
    },

    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Booking',
      required: true,
      index: true,
    },

    // Denormalised so the admin can see what holds a date without a join.
    bookingCode: { type: String, trim: true, default: null },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Customer',
      default: null,
    },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

/** The lock. Everything above exists to make this index possible. */
vehicleHoldSchema.index({ vehicleId: 1, day: 1 }, { unique: true });
// Drives the availability calendar: one vehicle, a span of days.
vehicleHoldSchema.index({ vehicleId: 1, day: 1, bookingId: 1 });

/** `YYYY-MM-DD` for a date, in the server's timezone. */
vehicleHoldSchema.statics.dayKey = function dayKey(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;

  // Built from the local parts rather than toISOString(), which would shift
  // the date by the UTC offset and silently hold the wrong day.
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

/**
 * Every day key a hire touches, from its start day up to but not including its
 * end day.
 *
 * The end day is excluded because that is the day the car comes back: a hire
 * from the 12th to the 15th occupies the 12th, 13th and 14th, and somebody else
 * may take it out on the 15th. A same-day hire still occupies one day, so the
 * list is never empty.
 */
vehicleHoldSchema.statics.dayKeysFor = function dayKeysFor(startAt, endAt) {
  const start = startAt instanceof Date ? startAt : new Date(startAt);
  const end = endAt instanceof Date ? endAt : new Date(endAt);

  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return [];

  const keys = [];
  // Midnight-anchored so adding days cannot drift across a DST boundary.
  const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const last = new Date(end.getFullYear(), end.getMonth(), end.getDate());

  while (cursor < last) {
    keys.push(this.dayKey(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }

  // A hire that starts and ends on one day still takes that day off the market.
  if (!keys.length) keys.push(this.dayKey(start));

  return keys;
};

module.exports = mongoose.model('VehicleHold', vehicleHoldSchema);
