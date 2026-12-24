'use strict';

const mongoose = require('mongoose');
const { toPublicUrl } = require('../utils/media');
const {
  VEHICLE_CATEGORY_VALUES,
  FUEL_TYPE_VALUES,
  TRANSMISSION_VALUES,
  AVAILABILITY_STATUS,
  AVAILABILITY_STATUS_VALUES,
  MAX_IMAGES_PER_VEHICLE,
} = require('../constants/vehicle');

/**
 * One specific vehicle in the fleet - a car with a registration plate, not a
 * category.
 *
 * Why this is a new collection rather than extra fields on VehicleType
 * ------------------------------------------------------------------
 * VehicleType answers "what can a customer book?" (Mini, Sedan, SUV) and is
 * what FareRule prices and what the Flutter app lists. A registration number,
 * an odometer reading and a set of photographs belong to one physical car, of
 * which a category may have many. Putting both in one document would mean
 * either a category with a single plate or a plate shared by a fleet.
 *
 * `vehicleTypeId` is the link: it says which bookable category this car serves,
 * so the existing per-km fare logic keeps working untouched while the admin
 * manages real vehicles.
 */

const vehicleImageSchema = new mongoose.Schema(
  {
    url: { type: String, required: true, trim: true },

    /**
     * Provider handle for deletion: a Cloudinary public_id, or the relative
     * path under the local upload directory. Without it, removing an image
     * from the array would orphan the file in storage forever.
     */
    storageKey: { type: String, trim: true, default: null },
    provider: { type: String, trim: true, default: 'database' },

    // Exactly one image per vehicle carries isPrimary; enforced in the
    // pre-validate hook below rather than left to call sites to remember.
    isPrimary: { type: Boolean, default: false },

    // Drives display order. The admin can drag to reorder.
    sortOrder: { type: Number, default: 0 },

    width: { type: Number, default: null },
    height: { type: Number, default: null },
    bytes: { type: Number, default: null },
    format: { type: String, trim: true, default: null },

    uploadedAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

const vehicleSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, minlength: 2, maxlength: 80 },
    brand: { type: String, required: true, trim: true, maxlength: 60 },
    model: { type: String, required: true, trim: true, maxlength: 60 },

    year: {
      type: Number,
      required: true,
      min: 1980,
      // One year ahead, since dealers register next year's models early.
      max: new Date().getFullYear() + 1,
    },

    category: { type: String, enum: VEHICLE_CATEGORY_VALUES, required: true, index: true },

    /**
     * Stored uppercase with spaces and hyphens stripped, so "tn 01 ab 1234",
     * "TN-01-AB-1234" and "TN01AB1234" cannot become three separate vehicles.
     * The normalisation happens in the pre-validate hook.
     */
    registrationNumber: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      uppercase: true,
      minlength: 4,
      maxlength: 20,
    },

    seatingCapacity: { type: Number, required: true, min: 1, max: 80 },
    fuelType: { type: String, enum: FUEL_TYPE_VALUES, required: true },
    transmission: { type: String, enum: TRANSMISSION_VALUES, required: true },

    description: { type: String, trim: true, maxlength: 2000, default: '' },
    features: { type: [String], default: [] },

    // Rental rates. pricePerKm and securityDeposit are optional, as the brief
    // specifies; a null pricePerKm means "not rented by distance".
    pricePerDay: { type: Number, required: true, min: 0 },
    pricePerKm: { type: Number, min: 0, default: null },
    securityDeposit: { type: Number, min: 0, default: 0 },

    currency: { type: String, default: 'INR', uppercase: true, maxlength: 3 },
    currencySymbol: { type: String, default: '₹', maxlength: 4 },

    availabilityStatus: {
      type: String,
      enum: AVAILABILITY_STATUS_VALUES,
      default: AVAILABILITY_STATUS.AVAILABLE,
      index: true,
    },

    images: { type: [vehicleImageSchema], default: [] },

    /**
     * The bookable category this car serves, so the customer-facing fare logic
     * (services/fare.service.js) applies unchanged. Optional: a vehicle can be
     * recorded before it is assigned to a category.
     */
    vehicleTypeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'VehicleType',
      default: null,
      index: true,
    },

    // Admin toggle, separate from availabilityStatus: an inactive vehicle is
    // hidden from the customer app entirely rather than shown as unavailable.
    isActive: { type: Boolean, default: true, index: true },

    registrationExpiryDate: { type: Date, default: null },
    insuranceExpiryDate: { type: Date, default: null },
    notes: { type: String, trim: true, maxlength: 1000, default: '' },

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

vehicleSchema.index({ createdAt: -1 });
// Drives the customer-facing fleet listing.
vehicleSchema.index({ isActive: 1, availabilityStatus: 1 });
// Drives the admin list's category filter with its default sort.
vehicleSchema.index({ category: 1, createdAt: -1 });
/**
 * Text index for the admin search box. Covers the fields an operator would
 * actually type: the plate, the brand and model, and the display name.
 */
vehicleSchema.index({ name: 'text', brand: 'text', model: 'text', registrationNumber: 'text' });

/**
 * Normalises the plate and keeps the image array internally consistent.
 *
 * Three invariants are repaired here rather than trusted from the caller, so a
 * document can never be saved in a shape the UI cannot render:
 *   1. at most MAX_IMAGES_PER_VEHICLE images
 *   2. exactly one isPrimary, when there is at least one image
 *   3. sortOrder is a dense 0..n-1 sequence in array order
 */
vehicleSchema.pre('validate', function normalise() {
  if (this.registrationNumber) {
    this.registrationNumber = String(this.registrationNumber)
      .toUpperCase()
      .replace(/[\s-]/g, '');
  }

  if (Array.isArray(this.features)) {
    // Drop blanks and duplicates; a feature list is a set, not a log.
    this.features = [
      ...new Set(
        this.features
          .map((feature) => String(feature).trim())
          .filter(Boolean)
          .map((feature) => feature.slice(0, 60))
      ),
    ].slice(0, 30);
  }

  if (Array.isArray(this.images)) {
    if (this.images.length > MAX_IMAGES_PER_VEHICLE) {
      this.invalidate(
        'images',
        `A vehicle can have at most ${MAX_IMAGES_PER_VEHICLE} photos.`
      );
      // Already invalid: ordering and cover-image repair below would only be
      // tidying a document that is not going to be saved.
      return;
    }

    this.images.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));

    if (this.images.length) {
      const primaries = this.images.filter((image) => image.isPrimary);

      if (primaries.length === 0) {
        // No cover chosen: the first image becomes it, so the app always has
        // something to show.
        this.images[0].isPrimary = true;
      } else if (primaries.length > 1) {
        // Keep the first and demote the rest.
        let seen = false;
        for (const image of this.images) {
          if (image.isPrimary && seen) image.isPrimary = false;
          if (image.isPrimary) seen = true;
        }
      }
    }

    this.images.forEach((image, index) => {
      image.sortOrder = index;
    });
  }
});

/**
 * How many vehicles are free, how many are out, and how many are in the
 * workshop - the figures behind the fleet cards on the dashboard and above the
 * vehicle list.
 *
 * It lives on the model rather than in a controller because two controllers
 * need the same numbers (admin/dashboard and admin/vehicle), and two
 * aggregations that were meant to agree are two aggregations that will one day
 * disagree.
 *
 * `available` counts every vehicle marked available, including any hidden from
 * the customer app; `availableInApp` is the subset a customer could actually
 * book right now. Both are reported because they answer different questions,
 * and reporting only one would make the other look like a bug.
 */
vehicleSchema.statics.availabilityCounts = async function availabilityCounts() {
  const rows = await this.aggregate([
    {
      $group: {
        _id: null,
        total: { $sum: 1 },
        available: {
          $sum: { $cond: [{ $eq: ['$availabilityStatus', AVAILABILITY_STATUS.AVAILABLE] }, 1, 0] },
        },
        booked: {
          $sum: { $cond: [{ $eq: ['$availabilityStatus', AVAILABILITY_STATUS.BOOKED] }, 1, 0] },
        },
        underMaintenance: {
          $sum: {
            $cond: [
              { $eq: ['$availabilityStatus', AVAILABILITY_STATUS.UNDER_MAINTENANCE] },
              1,
              0,
            ],
          },
        },
        availableInApp: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $eq: ['$availabilityStatus', AVAILABILITY_STATUS.AVAILABLE] },
                  { $ne: ['$isActive', false] },
                ],
              },
              1,
              0,
            ],
          },
        },
        hiddenFromApp: { $sum: { $cond: [{ $eq: ['$isActive', false] }, 1, 0] } },
      },
    },
    { $project: { _id: 0 } },
  ]);

  // An empty fleet produces no rows at all, not a row of zeroes.
  return (
    rows[0] || {
      total: 0,
      available: 0,
      booked: 0,
      underMaintenance: 0,
      availableInApp: 0,
      hiddenFromApp: 0,
    }
  );
};

/** The cover image, or the first one, or null for a vehicle with no photos. */
vehicleSchema.virtual('primaryImage').get(function primaryImage() {
  if (!this.images?.length) return null;
  return this.images.find((image) => image.isPrimary) || this.images[0];
});

/** Admin shape: everything, including storage keys and audit fields. */
vehicleSchema.methods.toAdminJSON = function toAdminJSON() {
  return {
    id: this._id.toString(),
    name: this.name,
    brand: this.brand,
    model: this.model,
    year: this.year,
    category: this.category,
    registrationNumber: this.registrationNumber,
    seatingCapacity: this.seatingCapacity,
    fuelType: this.fuelType,
    transmission: this.transmission,
    description: this.description || '',
    features: this.features || [],

    pricePerDay: this.pricePerDay,
    pricePerKm: this.pricePerKm,
    securityDeposit: this.securityDeposit || 0,
    currency: this.currency,
    currencySymbol: this.currencySymbol,

    availabilityStatus: this.availabilityStatus,
    isActive: this.isActive,

    images: (this.images || []).map((image) => ({
      id: image._id.toString(),
      url: toPublicUrl(image.url),
      isPrimary: Boolean(image.isPrimary),
      sortOrder: image.sortOrder ?? 0,
      width: image.width,
      height: image.height,
      bytes: image.bytes,
      format: image.format,
      provider: image.provider,
      uploadedAt: image.uploadedAt,
    })),
    primaryImageUrl: toPublicUrl(this.primaryImage?.url),
    imageCount: this.images?.length || 0,

    vehicleType: this.vehicleTypeId
      ? // Populated by the controller where the category name is wanted.
        this.vehicleTypeId.name
        ? {
            id: this.vehicleTypeId._id.toString(),
            name: this.vehicleTypeId.name,
            code: this.vehicleTypeId.code,
          }
        : { id: this.vehicleTypeId.toString(), name: null, code: null }
      : null,

    registrationExpiryDate: this.registrationExpiryDate,
    insuranceExpiryDate: this.insuranceExpiryDate,
    notes: this.notes || '',

    createdAt: this.createdAt,
    updatedAt: this.updatedAt,
  };
};

/**
 * Customer shape, served by the public fleet endpoint.
 *
 * Deliberately narrower than the admin shape: no storage keys, no audit
 * fields, no insurance dates, no internal notes. Those are operational data
 * the mobile app has no use for and should not be able to read.
 */
vehicleSchema.methods.toPublicJSON = function toPublicJSON() {
  return {
    id: this._id.toString(),
    name: this.name,
    brand: this.brand,
    model: this.model,
    year: this.year,
    category: this.category,
    seatingCapacity: this.seatingCapacity,
    fuelType: this.fuelType,
    transmission: this.transmission,
    description: this.description || '',
    features: this.features || [],

    pricePerDay: this.pricePerDay,
    pricePerKm: this.pricePerKm,
    securityDeposit: this.securityDeposit || 0,
    currency: this.currency,
    currencySymbol: this.currencySymbol,

    availabilityStatus: this.availabilityStatus,
    isAvailable: this.availabilityStatus === AVAILABILITY_STATUS.AVAILABLE,

    images: (this.images || [])
      .map((image) => ({
        url: toPublicUrl(image.url),
        isPrimary: Boolean(image.isPrimary),
        sortOrder: image.sortOrder ?? 0,
      }))
      // A row whose URL resolved to nothing is dropped rather than shipped as
      // a null the client would have to render around.
      .filter((image) => Boolean(image.url)),
    primaryImageUrl: toPublicUrl(this.primaryImage?.url),

    vehicleTypeId: this.vehicleTypeId
      ? (this.vehicleTypeId._id || this.vehicleTypeId).toString()
      : null,
  };
};

module.exports = mongoose.model('Vehicle', vehicleSchema);
