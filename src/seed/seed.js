'use strict';

/**
 * Seeds the data the Admin Web Application would normally own: vehicle
 * categories, their price lists, and the business contact details.
 *
 * Idempotent - it upserts by `code` / `isActive`, so running it twice does not
 * duplicate anything. Safe to re-run after editing the numbers below.
 *
 *   npm run seed            seed vehicles, fares and contact
 *   npm run seed -- --demo  also create a demo customer and a sample booking
 *
 * These prices are placeholders for development. Replace them from the admin
 * app before taking real bookings.
 */

const mongoose = require('mongoose');
const { env, assertRequiredConfig } = require('../config/env');
const logger = require('../config/logger');
const VehicleType = require('../models/VehicleType');
const Vehicle = require('../models/Vehicle');
const FareRule = require('../models/FareRule');
const BusinessContact = require('../models/BusinessContact');
const Customer = require('../models/Customer');
const Booking = require('../models/Booking');
const Counter = require('../models/Counter');
const { hashPassword } = require('../utils/password');
const {
  BOOKING_STATUS,
  BOOKING_TYPE,
  PAYMENT_METHOD,
  PAYMENT_STATUS,
} = require('../constants/domain');
const { AVAILABILITY_STATUS } = require('../constants/vehicle');
const hireService = require('../services/hire.service');

const VEHICLE_TYPES = [
  {
    code: 'MINI',
    name: 'Mini',
    description: 'Compact hatchback, best value for short city trips.',
    passengerCapacity: 4,
    luggageCapacity: 1,
    iconName: 'mini',
    defaultEtaMinutes: 3,
    sortOrder: 10,
    fare: {
      baseFare: 40,
      baseDistanceKm: 2,
      perKmRate: 12,
      perMinuteRate: 1,
      minimumFare: 60,
      waitingChargePerMinute: 1.5,
      freeWaitingMinutes: 5,
      platformFee: 10,
      taxPercent: 5,
      cancellationFee: 25,
      freeCancellationMinutes: 2,
    },
  },
  {
    code: 'SEDAN',
    name: 'Sedan',
    description: 'Comfortable saloon with room for luggage.',
    passengerCapacity: 4,
    luggageCapacity: 2,
    iconName: 'sedan',
    defaultEtaMinutes: 5,
    sortOrder: 20,
    fare: {
      baseFare: 55,
      baseDistanceKm: 2,
      perKmRate: 16,
      perMinuteRate: 1.5,
      minimumFare: 85,
      waitingChargePerMinute: 2,
      freeWaitingMinutes: 5,
      platformFee: 10,
      taxPercent: 5,
      cancellationFee: 30,
      freeCancellationMinutes: 2,
    },
  },
  {
    code: 'SUV',
    name: 'SUV',
    description: 'Seven seats for groups, hills and heavy luggage.',
    passengerCapacity: 6,
    luggageCapacity: 4,
    iconName: 'suv',
    defaultEtaMinutes: 7,
    sortOrder: 30,
    fare: {
      baseFare: 80,
      baseDistanceKm: 2,
      perKmRate: 22,
      perMinuteRate: 2,
      minimumFare: 130,
      waitingChargePerMinute: 2.5,
      freeWaitingMinutes: 5,
      platformFee: 15,
      taxPercent: 5,
      cancellationFee: 40,
      freeCancellationMinutes: 3,
    },
  },
  {
    code: 'PREMIUM',
    name: 'Premium',
    description: 'Top-end cars with professional chauffeurs.',
    passengerCapacity: 4,
    luggageCapacity: 3,
    iconName: 'premium',
    defaultEtaMinutes: 9,
    sortOrder: 40,
    fare: {
      baseFare: 120,
      baseDistanceKm: 3,
      perKmRate: 30,
      perMinuteRate: 3,
      minimumFare: 200,
      waitingChargePerMinute: 4,
      freeWaitingMinutes: 7,
      platformFee: 20,
      additionalCharges: [{ label: 'Premium service fee', amount: 25 }],
      nightSurcharge: { enabled: true, startHour: 23, endHour: 5, multiplier: 1.25 },
      taxPercent: 5,
      cancellationFee: 60,
      freeCancellationMinutes: 3,
    },
  },
];

/**
 * Hireable vehicles - actual cars with plates, as opposed to the categories
 * above.
 *
 * A hire books one of these for a date range and is priced from its
 * `pricePerDay`, so without at least one the customer app has nothing to offer
 * and the booking flow cannot be exercised at all. The categories are still
 * seeded because `FareRule` prices them and the catalogue screen lists them;
 * `typeCode` links each car to the category it serves.
 *
 * Placeholder plates and prices for development. Replace them from the admin
 * app before taking real bookings.
 */
const VEHICLES = [
  {
    typeCode: 'MINI',
    name: 'Swift Hatchback',
    brand: 'Maruti',
    model: 'Swift VXi',
    year: 2022,
    category: 'car',
    registrationNumber: 'TN01AA1001',
    seatingCapacity: 4,
    fuelType: 'petrol',
    transmission: 'manual',
    description: 'Compact hatchback, easy to park, good for city runs.',
    features: ['AC', 'Bluetooth', 'USB charging'],
    pricePerDay: 1600,
    pricePerKm: 11,
    securityDeposit: 2000,
  },
  {
    typeCode: 'SEDAN',
    name: 'Swift Dzire',
    brand: 'Maruti',
    model: 'Dzire VXi',
    year: 2023,
    category: 'car',
    registrationNumber: 'TN01AB1234',
    seatingCapacity: 4,
    fuelType: 'petrol',
    transmission: 'manual',
    description: 'Clean sedan with a proper boot. Good for airport runs.',
    features: ['AC', 'Bluetooth', 'USB charging', 'Reverse camera'],
    pricePerDay: 2200,
    pricePerKm: 14,
    securityDeposit: 3000,
  },
  {
    typeCode: 'SUV',
    name: 'Innova Crysta',
    brand: 'Toyota',
    model: 'Innova Crysta',
    year: 2021,
    category: 'suv',
    registrationNumber: 'TN02CD5678',
    seatingCapacity: 7,
    fuelType: 'diesel',
    transmission: 'manual',
    description: 'Seven seats and room for luggage. The hill-station choice.',
    features: ['AC', 'Bluetooth', 'Roof carrier', 'Reclining seats'],
    pricePerDay: 3800,
    pricePerKm: 19,
    securityDeposit: 5000,
  },
  {
    typeCode: 'PREMIUM',
    name: 'Honda City',
    brand: 'Honda',
    model: 'City ZX',
    year: 2023,
    category: 'car',
    registrationNumber: 'TN03EF9012',
    seatingCapacity: 4,
    fuelType: 'petrol',
    transmission: 'automatic',
    description: 'Automatic, quiet, and the smartest car on the list.',
    features: ['AC', 'Sunroof', 'Leather seats', 'Android Auto'],
    pricePerDay: 4500,
    pricePerKm: 26,
    securityDeposit: 6000,
  },
];

/**
 * The operator's own details, which the app shows on the Support screen and
 * behind the Contact button on a booking.
 *
 * Seeded once and then left alone - `seedBusinessContact` below does not
 * overwrite an existing row, because these are the real numbers an operator
 * edits in the panel and a re-seed must not revert them. Change them here only
 * for a fresh install; change them in the admin panel for a live one.
 *
 * The phone numbers and the website are placeholders until the operator sets
 * their own. They are deliberately obvious placeholders rather than
 * plausible-looking numbers: a wrong number a customer actually dials is worse
 * than one that is visibly unset.
 */
const BUSINESS_CONTACT = {
  businessName: process.env.APP_NAME || 'PP Travels & Cab',
  adminContactName: 'PP Travels Service',
  adminPhone: process.env.SEED_SUPPORT_PHONE || '+919000000000',
  adminEmail: process.env.SEED_SUPPORT_EMAIL || 'arunsivalingam29@gmail.com',
  supportPhone: process.env.SEED_SUPPORT_PHONE || '+919000000000',
  supportEmail: process.env.SEED_SUPPORT_EMAIL || 'arunsivalingam29@gmail.com',
  whatsappNumber: process.env.SEED_SUPPORT_PHONE || '+919000000000',
  addressLine: '1 Example Road',
  city: 'Coimbatore',
  state: 'Tamil Nadu',
  postalCode: '641001',
  country: 'India',
  websiteUrl: '',
  termsUrl: '',
  privacyUrl: '',
  workingHours: 'Mon-Sun, 24 hours',
  supportHours: 'Mon-Sun, 6:00 to 23:00',
  isActive: true,
};

async function seedVehiclesAndFares() {
  const results = [];

  for (const definition of VEHICLE_TYPES) {
    const { fare, ...vehicleFields } = definition;

    const vehicle = await VehicleType.findOneAndUpdate(
      { code: definition.code },
      { $set: { ...vehicleFields, isActive: true } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    // One active rule per vehicle. Replacing it rather than inserting a new one
    // keeps re-runs from stacking up price lists.
    await FareRule.findOneAndUpdate(
      { vehicleTypeId: vehicle._id, isActive: true },
      {
        $set: {
          vehicleTypeId: vehicle._id,
          currency: 'INR',
          currencySymbol: '₹',
          surgeMultiplier: 1,
          effectiveFrom: new Date(Date.now() - 60_000),
          isActive: true,
          ...fare,
        },
      },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    results.push(`${vehicle.code} (${vehicle.name})`);
  }

  logger.info(`Vehicle categories and fare rules: ${results.join(', ')}`);
}

/**
 * Seeds the hireable cars.
 *
 * Upserts by registration number, which is the vehicle's natural key and
 * already unique, so re-running does not duplicate the fleet. The availability
 * flag is deliberately *not* in the `$set`: re-seeding must not put a car that
 * is currently out on hire back on the market.
 */
async function seedVehicles() {
  const results = [];

  for (const definition of VEHICLES) {
    const { typeCode, ...fields } = definition;

    const vehicleType = await VehicleType.findOne({ code: typeCode });
    if (!vehicleType) {
      logger.warn(`No "${typeCode}" category, so ${fields.name} was skipped.`);
      continue;
    }

    const vehicle = await Vehicle.findOneAndUpdate(
      { registrationNumber: fields.registrationNumber },
      {
        $set: { ...fields, vehicleTypeId: vehicleType._id, isActive: true },
        // Only on insert, so a car out on hire is not freed by a re-run.
        $setOnInsert: { availabilityStatus: AVAILABILITY_STATUS.AVAILABLE },
      },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    results.push(`${vehicle.registrationNumber} (${vehicle.name})`);
  }

  logger.info(`Hireable vehicles: ${results.join(', ')}`);
}

async function seedBusinessContact() {
  const existing = await BusinessContact.findOne({ isActive: true });

  if (existing) {
    logger.info(`Business contact already configured: ${existing.businessName} (left unchanged)`);
    return existing;
  }

  const contact = await BusinessContact.create(BUSINESS_CONTACT);
  logger.info(`Business contact created: ${contact.businessName}`);
  logger.warn(
    'Business contact holds placeholder numbers. Replace them from the Admin Web App before going live.'
  );
  return contact;
}

/** Demo customer + one booking, so the app has something to show on first run. */
async function seedDemoData() {
  const phone = '+919876543210';
  const password = 'Password123';

  let customer = await Customer.findOne({ phone });

  if (!customer) {
    customer = await Customer.create({
      fullName: 'Demo Customer',
      phone,
      email: 'demo.customer@example.com',
      passwordHash: await hashPassword(password),
      phoneVerified: true,
      emailVerified: true,
      savedAddresses: [
        {
          label: 'Home',
          address: '12 Gandhipuram, Coimbatore, Tamil Nadu',
          latitude: 11.0183,
          longitude: 76.9725,
        },
        {
          label: 'Office',
          address: 'Tidel Park, Coimbatore, Tamil Nadu',
          latitude: 11.03,
          longitude: 77.0434,
        },
      ],
    });
    logger.info(`Demo customer created: ${phone} / ${password}`);
  } else {
    logger.info(`Demo customer already exists: ${phone}`);
  }

  const existingBooking = await Booking.findOne({ customerId: customer._id });
  if (existingBooking) {
    logger.info(`Demo booking already exists: ${existingBooking.bookingCode}`);
    return;
  }

  const vehicle = await Vehicle.findOne({ registrationNumber: 'TN01AB1234' }).populate(
    'vehicleTypeId',
    'name code'
  );

  if (!vehicle) {
    logger.warn('No seeded vehicle to hire, so the demo booking was skipped.');
    return;
  }

  const pickup = {
    address: '12 Gandhipuram, Coimbatore, Tamil Nadu',
    latitude: 11.0183,
    longitude: 76.9725,
  };
  const destination = {
    address: 'Tidel Park, Coimbatore, Tamil Nadu',
    latitude: 11.03,
    longitude: 77.0434,
  };

  /**
   * A finished hire, so My Bookings has something in its history and the
   * booking detail screen has a real example to render.
   *
   * Deliberately in the past and already completed: an active hire would need
   * day-holds in VehicleHold to match, and seeding a live booking whose lock
   * was never taken would leave the fleet contradicting itself. A completed one
   * holds nothing, which is exactly right.
   */
  const DAY = 24 * 60 * 60 * 1000;
  const startAt = new Date(Date.now() - 5 * DAY);
  const endAt = new Date(Date.now() - 3 * DAY);
  const days = 2;

  const hire = {
    startAt,
    endAt,
    days,
    dailyRate: vehicle.pricePerDay,
    hireCharge: vehicle.pricePerDay * days,
    securityDeposit: vehicle.securityDeposit || 0,
  };

  const fareBreakdown = hireService.hireFareBreakdown({
    hire,
    currency: vehicle.currency || 'INR',
    currencySymbol: vehicle.currencySymbol || '₹',
  });

  const category = hireService.categoryLabel(vehicle);
  const contact = await BusinessContact.findOne({ isActive: true });
  const seq = await Counter.next('bookingCode');

  const booking = await Booking.create({
    bookingCode: `TX-${String(seq).padStart(6, '0')}`,
    bookingType: BOOKING_TYPE.HIRE,

    customerId: customer._id,
    customerName: customer.fullName,
    customerPhone: customer.phone,
    customerEmail: customer.email,

    vehicleId: vehicle._id,
    vehicle: hireService.vehicleSnapshot(vehicle),
    hire,

    vehicleTypeId: category.id || null,
    vehicleTypeName: category.name,
    vehicleTypeCode: category.code,

    pickup,
    destination,
    distanceKm: 0,
    durationMinutes: 0,
    distanceSource: 'unmeasured',

    estimatedFare: fareBreakdown.total,
    finalFare: fareBreakdown.total,
    fareBreakdown,

    bookingStatus: BOOKING_STATUS.COMPLETED,
    statusHistory: [
      { status: BOOKING_STATUS.PENDING, at: new Date(startAt.getTime() - DAY) },
      { status: BOOKING_STATUS.CONFIRMED, at: new Date(startAt.getTime() - 3600_000) },
      { status: BOOKING_STATUS.COMPLETED, at: endAt },
    ],

    paymentMethod: PAYMENT_METHOD.CASH,
    paymentStatus: PAYMENT_STATUS.PAID,
    payment: {
      amount: fareBreakdown.total,
      currency: fareBreakdown.currency,
      currencySymbol: fareBreakdown.currencySymbol,
      collectedAt: endAt,
      verifiedAt: endAt,
      history: [
        { status: PAYMENT_STATUS.PENDING, at: startAt, byRole: 'customer', note: 'Cash on travel.' },
        { status: PAYMENT_STATUS.PAID, at: endAt, byRole: 'admin', note: 'Cash collected.' },
      ],
    },

    scheduledAt: startAt,
    businessContactSnapshot: contact ? contact.toSnapshot() : null,
    completedAt: endAt,
    source: 'seed',
  });

  logger.info(`Demo booking created: ${booking.bookingCode} (${days}-day hire, completed)`);
}

async function main() {
  const withDemo = process.argv.includes('--demo');

  assertRequiredConfig();
  await mongoose.connect(env.mongoUri, { serverSelectionTimeoutMS: 10000 });
  logger.info(`Connected to MongoDB (${env.nodeEnv})`);

  await seedVehiclesAndFares();
  // After the categories: each car links to the category it serves.
  await seedVehicles();
  await seedBusinessContact();

  if (withDemo) {
    await seedDemoData();
  } else {
    logger.info('Skipping demo customer and booking. Pass --demo to create them.');
  }

  await mongoose.disconnect();
  logger.info('Seed complete.');
}

main().catch(async (err) => {
  logger.error(`Seed failed: ${err.message}`);
  logger.error(err.stack);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
