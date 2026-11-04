'use strict';

/**
 * Enums for the fleet: individual vehicles the admin owns and photographs.
 *
 * Kept apart from constants/domain.js because these belong to the admin fleet
 * module, not to the customer booking flow. The one place they meet is
 * `Vehicle.vehicleTypeId`, which links a specific car to the bookable category
 * (Mini / Sedan / SUV) that FareRule prices.
 *
 * admin-travels/src/lib/vehicleConstants.js mirrors these for the form dropdowns.
 */

const VEHICLE_CATEGORY = {
  CAR: 'car',
  SUV: 'suv',
  VAN: 'van',
  BUS: 'bus',
  BIKE: 'bike',
  TEMPO: 'tempo',
};

const VEHICLE_CATEGORY_VALUES = Object.values(VEHICLE_CATEGORY);

/**
 * Display labels, because the stored values are lowercase keys and a booking
 * has to carry something readable.
 *
 * Spelt out rather than derived by capitalising: "SUV" is an acronym and "Car"
 * is a word, and no rule based on length or position tells them apart - both
 * are three letters. admin-travels/src/lib/vehicleConstants.js mirrors this.
 */
const VEHICLE_CATEGORY_LABELS = {
  [VEHICLE_CATEGORY.CAR]: 'Car',
  [VEHICLE_CATEGORY.SUV]: 'SUV',
  [VEHICLE_CATEGORY.VAN]: 'Van',
  [VEHICLE_CATEGORY.BUS]: 'Bus',
  [VEHICLE_CATEGORY.BIKE]: 'Bike',
  [VEHICLE_CATEGORY.TEMPO]: 'Tempo',
};

const FUEL_TYPE = {
  PETROL: 'petrol',
  DIESEL: 'diesel',
  CNG: 'cng',
  LPG: 'lpg',
  ELECTRIC: 'electric',
  HYBRID: 'hybrid',
};

const FUEL_TYPE_VALUES = Object.values(FUEL_TYPE);

const TRANSMISSION = {
  MANUAL: 'manual',
  AUTOMATIC: 'automatic',
};

const TRANSMISSION_VALUES = Object.values(TRANSMISSION);

const AVAILABILITY_STATUS = {
  AVAILABLE: 'available',
  BOOKED: 'booked',
  UNDER_MAINTENANCE: 'under_maintenance',
};

const AVAILABILITY_STATUS_VALUES = Object.values(AVAILABILITY_STATUS);

/**
 * Image rules, enforced on the server as well as in the browser. The brief
 * fixes the limit at 5 photos; VEHICLE_MAX_IMAGES can lower it but the
 * controller treats whatever it resolves to as hard.
 */
const MAX_IMAGES_PER_VEHICLE = 5;

/**
 * Accepted image types. Both the MIME type and the magic bytes are checked -
 * a MIME type is client-supplied and trivially spoofed, so a file claiming to
 * be a PNG is also required to start like one (see services/storage.service.js).
 */
const ALLOWED_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

const IMAGE_EXTENSION_BY_MIME = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

module.exports = {
  VEHICLE_CATEGORY,
  VEHICLE_CATEGORY_VALUES,
  FUEL_TYPE,
  FUEL_TYPE_VALUES,
  TRANSMISSION,
  TRANSMISSION_VALUES,
  AVAILABILITY_STATUS,
  AVAILABILITY_STATUS_VALUES,
  VEHICLE_CATEGORY_LABELS,
  MAX_IMAGES_PER_VEHICLE,
  ALLOWED_IMAGE_MIME_TYPES,
  IMAGE_EXTENSION_BY_MIME,
};
