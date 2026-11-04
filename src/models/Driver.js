'use strict';

const mongoose = require('mongoose');
const Counter = require('./Counter');
const {
  DRIVER_STATUS,
  DRIVER_STATUS_VALUES,
  DRIVER_ID_PREFIX,
  DRIVER_ID_COUNTER,
  DRIVER_ID_PAD,
} = require('../constants/driver');

/**
 * One driver in the roster.
 *
 * Why this is its own collection
 * ------------------------------
 * `Booking.driver` already stores a driver, but as a *snapshot*: the name,
 * phone and plate as they were when that trip was assigned, frozen so the
 * booking can still explain itself years later. That is the right shape for a
 * booking and the wrong shape for a roster - there is nowhere to record a
 * licence, nowhere to mark somebody off duty, and a driver who has not driven
 * yet does not exist at all.
 *
 * So the roster lives here, and `Booking.driver` keeps copying what it needs at
 * assignment time. Nothing in the booking flow changes.
 *
 * `assignedVehicleId` is the optional link to the fleet: which car this driver
 * normally takes out. It deliberately does not drive
 * `Vehicle.availabilityStatus`, which the admin sets explicitly - a rostered
 * driver does not mean the car is out on hire.
 */

const driverSchema = new mongoose.Schema(
  {
    /**
     * The printable reference an operator actually uses - `DRV-0007`, or
     * whatever the admin typed. Stored as typed, minus spaces and uppercased,
     * so the hyphen that makes it readable survives.
     */
    driverId: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      minlength: 2,
      maxlength: 20,
      index: true,
    },

    /**
     * `driverId` with the punctuation taken out, and the field the unique index
     * actually sits on.
     *
     * Uniqueness cannot be enforced on the printable form: `DRV-0002` and
     * `DRV0002` are the same code read aloud, and a plate is normalised for
     * exactly this reason (see Vehicle.registrationNumber). But a plate is
     * *stored* stripped, which a plate can afford and this cannot - a generated
     * `DRV0007` is harder to read back than `DRV-0007`. So the display form is
     * kept and the comparison key is derived, which is the only way to have
     * both.
     *
     * Maintained by the pre-validate hook; never set by a caller, and left out
     * of `toAdminJSON` because it is an implementation detail of the index.
     */
    driverIdKey: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      uppercase: true,
      minlength: 2,
      maxlength: 20,
    },

    fullName: { type: String, required: true, trim: true, minlength: 2, maxlength: 80 },

    /**
     * E.164, like Customer.phone, and unique: a mobile number is how dispatch
     * reaches a driver, so two roster rows sharing one number means somebody
     * has been entered twice. Normalised by utils/phone.js in the controller.
     */
    phone: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      match: [/^\+[1-9]\d{7,14}$/, 'Phone must be stored in E.164 format.'],
    },

    // A landline or a relative's number. Neither unique nor required.
    alternatePhone: {
      type: String,
      trim: true,
      default: null,
      match: [/^\+[1-9]\d{7,14}$/, 'Alternate phone must be stored in E.164 format.'],
    },

    /**
     * Optional, because plenty of drivers have no email. `sparse` on the index
     * below is what stops the unique constraint colliding on every driver
     * without one.
     */
    email: {
      type: String,
      trim: true,
      lowercase: true,
      default: undefined,
      maxlength: 160,
      match: [/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/, 'Email address is not valid.'],
    },

    /**
     * Stored uppercase with spaces and hyphens stripped, for the same reason as
     * a registration plate: one licence must not be enterable as three.
     */
    licenceNumber: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      uppercase: true,
      minlength: 4,
      maxlength: 24,
    },

    licenceExpiryDate: { type: Date, default: null },

    dateOfBirth: { type: Date, default: null },
    address: { type: String, trim: true, maxlength: 300, default: '' },
    city: { type: String, trim: true, maxlength: 80, default: '' },

    experienceYears: { type: Number, min: 0, max: 60, default: null },
    joinedOn: { type: Date, default: null },

    status: {
      type: String,
      enum: DRIVER_STATUS_VALUES,
      default: DRIVER_STATUS.AVAILABLE,
      index: true,
    },

    // Set by whatever rates completed trips; the panel only displays it.
    rating: { type: Number, min: 0, max: 5, default: null },

    /** The car this driver normally takes out. Optional, and reassignable. */
    assignedVehicleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Vehicle',
      default: null,
      index: true,
    },

    emergencyContactName: { type: String, trim: true, maxlength: 80, default: '' },
    emergencyContactPhone: { type: String, trim: true, maxlength: 20, default: '' },

    notes: { type: String, trim: true, maxlength: 1000, default: '' },

    /**
     * Admin toggle, separate from `status`: an inactive driver is one who has
     * left, kept on file so the audit trail still reads, rather than one who is
     * merely off duty today.
     */
    isActive: { type: Boolean, default: true, index: true },

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

driverSchema.index({ createdAt: -1 });
// Drives the list's default sort under a status filter.
driverSchema.index({ status: 1, createdAt: -1 });
driverSchema.index({ email: 1 }, { unique: true, sparse: true });

/**
 * The three normalisation rules, as statics rather than inline in the hook.
 *
 * The controller has to apply the same rules before it saves, because its
 * "is this already taken?" queries run against stored values. Two copies of a
 * rule would mean a pre-check that passes and a save that then fails on an
 * E11000 naming an index instead of a field, so there is one copy and both
 * call sites use it.
 */

/** The stored form of a driver ID: uppercase, no spaces. Keeps the hyphen. */
driverSchema.statics.normaliseDriverId = function normaliseDriverId(value) {
  return String(value ?? '')
    .toUpperCase()
    .replace(/\s/g, '');
};

/** Its comparison form: letters and digits only, which the unique index uses. */
driverSchema.statics.driverIdKeyOf = function driverIdKeyOf(value) {
  return String(value ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
};

/** A licence number, stripped like a registration plate. */
driverSchema.statics.normaliseLicence = function normaliseLicence(value) {
  return String(value ?? '')
    .toUpperCase()
    .replace(/[\s-]/g, '');
};

/** Applies those rules, so a caller cannot save an unnormalised identifier. */
driverSchema.pre('validate', function normalise(next) {
  if (this.driverId) {
    this.driverId = this.constructor.normaliseDriverId(this.driverId);
    this.driverIdKey = this.constructor.driverIdKeyOf(this.driverId);
  }

  if (this.licenceNumber) {
    this.licenceNumber = this.constructor.normaliseLicence(this.licenceNumber);
  }

  next();
});

/** `7` -> `DRV-0007`. */
function formatDriverId(seq) {
  return `${DRIVER_ID_PREFIX}-${String(seq).padStart(DRIVER_ID_PAD, '0')}`;
}

/**
 * Claims the next free generated code, e.g. `DRV-0007`.
 *
 * The counter alone is not enough: an admin may have typed `DRV-0007` by hand
 * last week and the sequence knows nothing about it, so a generated code can
 * collide with a manual one. The loop steps over anything already taken rather
 * than handing back a code that would fail to save, and `attempts` bounds it so
 * a pathological roster cannot spin here forever.
 *
 * This consumes sequence numbers, so it belongs on the save path only. Use
 * `peekNextDriverId` to show somebody what they would get.
 */
driverSchema.statics.nextDriverId = async function nextDriverId(attempts = 20) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const seq = await Counter.next(DRIVER_ID_COUNTER);
    const candidate = formatDriverId(seq);

    // Checked against the key, so a hand-typed `DRV0007` also counts as taken.
    const taken = await this.exists({ driverIdKey: this.driverIdKeyOf(candidate) });
    if (!taken) return candidate;
  }

  // Out of patience: fall back to something that cannot already be in use.
  return `${DRIVER_ID_PREFIX}-${Date.now().toString(36).toUpperCase()}`;
};

/**
 * What `nextDriverId` would hand out, without consuming it.
 *
 * Read-only on purpose. The create form shows this as a placeholder, and if
 * the preview incremented the counter then opening the form five times and
 * saving once would produce `DRV-0006` while the field had promised
 * `DRV-0001`. Two admins with the form open therefore see the same suggestion,
 * and whoever saves second is told the code is taken - which is the honest
 * trade, because the alternative burns a number every time somebody opens the
 * form and walks away.
 *
 * Returns null if no free code can be found, which the caller shows as a
 * generic hint rather than a promise it cannot keep.
 */
driverSchema.statics.peekNextDriverId = async function peekNextDriverId(attempts = 20) {
  const counter = await Counter.findById(DRIVER_ID_COUNTER).select('seq').lean();
  let seq = (counter?.seq || 0) + 1;

  for (let attempt = 0; attempt < attempts; attempt += 1, seq += 1) {
    const candidate = formatDriverId(seq);
    const taken = await this.exists({ driverIdKey: this.driverIdKeyOf(candidate) });
    if (!taken) return candidate;
  }

  return null;
};

/**
 * The roster's headline figures, computed in MongoDB rather than by loading
 * every driver and reducing in Node, so the cards stay cheap as the collection
 * grows.
 *
 * "Available" counts only active drivers: somebody who has left the company is
 * not available to dispatch, whatever status their record was last left in.
 */
driverSchema.statics.statusCounts = async function statusCounts() {
  const rows = await this.aggregate([
    {
      $group: {
        _id: null,
        total: { $sum: 1 },
        active: { $sum: { $cond: [{ $ne: ['$isActive', false] }, 1, 0] } },
        available: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $eq: ['$status', DRIVER_STATUS.AVAILABLE] },
                  { $ne: ['$isActive', false] },
                ],
              },
              1,
              0,
            ],
          },
        },
        onTrip: { $sum: { $cond: [{ $eq: ['$status', DRIVER_STATUS.ON_TRIP] }, 1, 0] } },
        offDuty: { $sum: { $cond: [{ $eq: ['$status', DRIVER_STATUS.OFF_DUTY] }, 1, 0] } },
        suspended: { $sum: { $cond: [{ $eq: ['$status', DRIVER_STATUS.SUSPENDED] }, 1, 0] } },
        withVehicle: { $sum: { $cond: [{ $ne: ['$assignedVehicleId', null] }, 1, 0] } },
      },
    },
    { $project: { _id: 0 } },
  ]);

  // An empty collection produces no rows at all, not a row of zeroes.
  return (
    rows[0] || {
      total: 0,
      active: 0,
      available: 0,
      onTrip: 0,
      offDuty: 0,
      suspended: 0,
      withVehicle: 0,
    }
  );
};

/** True while the licence on file carries an expiry date that has passed. */
driverSchema.virtual('isLicenceExpired').get(function isLicenceExpired() {
  if (!this.licenceExpiryDate) return false;
  return this.licenceExpiryDate.getTime() < Date.now();
});

/** Admin shape: everything, including the audit fields. */
driverSchema.methods.toAdminJSON = function toAdminJSON() {
  // Populated by the controller wherever the assigned car's details are wanted.
  const vehicle = this.assignedVehicleId;
  const isPopulated = Boolean(vehicle && typeof vehicle === 'object' && vehicle.name);

  return {
    id: this._id.toString(),
    driverId: this.driverId,
    fullName: this.fullName,
    phone: this.phone,
    alternatePhone: this.alternatePhone || null,
    email: this.email || null,

    licenceNumber: this.licenceNumber,
    licenceExpiryDate: this.licenceExpiryDate,
    isLicenceExpired: this.isLicenceExpired,

    dateOfBirth: this.dateOfBirth,
    address: this.address || '',
    city: this.city || '',
    experienceYears: this.experienceYears,
    joinedOn: this.joinedOn,

    status: this.status,
    rating: this.rating,
    isActive: this.isActive,

    assignedVehicle: vehicle
      ? isPopulated
        ? {
            id: vehicle._id.toString(),
            name: vehicle.name,
            registrationNumber: vehicle.registrationNumber,
            // Carried through so the roster can show whether the car this
            // driver takes out is free right now.
            availabilityStatus: vehicle.availabilityStatus,
          }
        : {
            id: vehicle.toString(),
            name: null,
            registrationNumber: null,
            availabilityStatus: null,
          }
      : null,

    emergencyContactName: this.emergencyContactName || '',
    emergencyContactPhone: this.emergencyContactPhone || '',
    notes: this.notes || '',

    createdAt: this.createdAt,
    updatedAt: this.updatedAt,
  };
};

module.exports = mongoose.model('Driver', driverSchema);
