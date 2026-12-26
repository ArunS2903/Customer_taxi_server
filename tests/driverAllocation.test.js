'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test_access_secret_value';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test_refresh_secret_value';
process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/test';

const Booking = require('../src/models/Booking');
const allocation = require('../src/services/driverAllocation.service');
const emailProvider = require('../src/services/email.provider');
const notificationService = require('../src/services/notification.service');
const schemas = require('../src/validators/booking');
const { BOOKING_STATUS, DRIVER_ALLOCATION_STATUS } = require('../src/constants/domain');
const { DRIVER_STATUS } = require('../src/constants/driver');

/**
 * Driver allocation: the status path, the snapshot, the derived status, and the
 * SMS wording.
 *
 * No database. Everything tested here is either pure or an unsaved Mongoose
 * document, which is what makes the derived status worth testing at all - it is
 * computed from the document rather than stored, so it can be exercised without
 * a round trip.
 */

/** A hire booking in memory, never saved. */
function makeBooking(overrides = {}) {
  return new Booking({
    bookingCode: 'TX-000042',
    customerId: new mongoose.Types.ObjectId(),
    customerName: 'Asha Babu',
    customerPhone: '+919876543210',
    bookingType: 'hire',
    vehicleId: new mongoose.Types.ObjectId(),
    vehicle: {
      name: 'Swift Dzire',
      brand: 'Maruti',
      model: 'Dzire',
      year: 2022,
      registrationNumber: 'TN01AB1234',
      category: 'car',
      seatingCapacity: 5,
      imageUrl: 'https://example.test/cover.jpg',
      imageUrls: ['https://example.test/cover.jpg', 'https://example.test/side.jpg'],
    },
    hire: {
      startAt: new Date('2026-11-12T09:00:00Z'),
      endAt: new Date('2026-11-15T09:00:00Z'),
      days: 3,
      dailyRate: 2000,
      hireCharge: 6000,
      securityDeposit: 3000,
    },
    vehicleTypeName: 'Car',
    pickup: { address: 'Gandhipuram', latitude: 11.0, longitude: 76.9 },
    destination: { address: 'Ooty', latitude: 11.4, longitude: 76.7 },
    distanceKm: 86,
    durationMinutes: 150,
    estimatedFare: 9000,
    fareBreakdown: { currency: 'INR', currencySymbol: '₹', total: 9000 },
    bookingStatus: BOOKING_STATUS.PENDING,
    paymentMethod: 'Cash',
    ...overrides,
  });
}

/** A roster entry, as the allocation service reads one. */
function makeDriver(overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId(),
    driverId: 'DRV-0007',
    fullName: 'Rahul Kumar',
    phone: '+919812345678',
    licenceNumber: 'TN1420190001234',
    licenceExpiryDate: null,
    isActive: true,
    status: DRIVER_STATUS.AVAILABLE,
    rating: 4.6,
    assignedVehicleId: null,
    isLicenceExpired: false,
    ...overrides,
  };
}

test.describe('driverAllocationStatus', () => {
  test('reads Not Allocated on a fresh booking', () => {
    const booking = makeBooking();
    assert.equal(booking.isDriverAllocated, false);
    assert.equal(booking.driverAllocationStatus, DRIVER_ALLOCATION_STATUS.NOT_ALLOCATED);
  });

  test('reads Allocated once a driver is on it', () => {
    const booking = makeBooking();
    booking.driver = { name: 'Rahul Kumar', phone: '+919812345678' };

    assert.equal(booking.isDriverAllocated, true);
    assert.equal(booking.driverAllocationStatus, DRIVER_ALLOCATION_STATUS.ALLOCATED);
  });

  test('an empty driver sub-document is not an allocation', () => {
    // The trap this guards: `{}` is truthy, so testing the sub-document's
    // existence rather than its contents would report a driver that is not
    // there, and the app would show "driver assigned" with nobody to name.
    const booking = makeBooking();
    booking.driver = {};

    assert.equal(booking.isDriverAllocated, false);
    assert.equal(booking.driverAllocationStatus, DRIVER_ALLOCATION_STATUS.NOT_ALLOCATED);
  });

  test('is carried in every response shape', () => {
    const booking = makeBooking();
    booking.driver = { name: 'Rahul Kumar', phone: '+919812345678', assignedAt: new Date() };

    const publicJson = booking.toPublicJSON();
    assert.equal(publicJson.driverAllocationStatus, DRIVER_ALLOCATION_STATUS.ALLOCATED);
    assert.equal(publicJson.driverAllocation.isAllocated, true);
    assert.equal(publicJson.driverAllocation.driverName, 'Rahul Kumar');
    assert.equal(publicJson.driver.phone, '+919812345678');

    const listJson = booking.toListJSON();
    assert.equal(listJson.driverAllocationStatus, DRIVER_ALLOCATION_STATUS.ALLOCATED);
    assert.equal(listJson.driverName, 'Rahul Kumar');
  });

  test('the allocation block is readable before there is a driver', () => {
    // The whole reason it sits beside `driver` rather than inside it: a client
    // must be able to render the field without first testing a null.
    const json = makeBooking().toPublicJSON();

    assert.equal(json.driver, null);
    assert.equal(json.driverAllocation.status, DRIVER_ALLOCATION_STATUS.NOT_ALLOCATED);
    assert.equal(json.driverAllocation.isAllocated, false);
    assert.equal(json.driverAllocation.driverName, null);
  });

  test('the admin shape carries the SMS outcome, the customer shape does not', () => {
    const booking = makeBooking();
    booking.driver = {
      name: 'Rahul Kumar',
      phone: '+919812345678',
      allocatedByAdminName: 'priya',
      smsTo: '+919876543210',
      smsSentAt: new Date(),
    };

    assert.equal(booking.toAdminJSON().driver.allocatedBy, 'priya');
    assert.ok(booking.toAdminJSON().driver.smsSentAt);

    const customerDriver = booking.toPublicJSON().driver;
    assert.equal(customerDriver.allocatedBy, undefined);
    assert.equal(customerDriver.smsTo, undefined);
    assert.equal(customerDriver.smsSentAt, undefined);
  });
});

test.describe('statusPathToAssigned', () => {
  test('walks Pending through Confirmed, because one hop is not legal', () => {
    assert.deepEqual(allocation.statusPathToAssigned(BOOKING_STATUS.PENDING), [
      BOOKING_STATUS.CONFIRMED,
      BOOKING_STATUS.DRIVER_ASSIGNED,
    ]);
  });

  test('moves Confirmed straight to Driver Assigned', () => {
    assert.deepEqual(allocation.statusPathToAssigned(BOOKING_STATUS.CONFIRMED), [
      BOOKING_STATUS.DRIVER_ASSIGNED,
    ]);
  });

  test('does nothing when the booking is already Driver Assigned', () => {
    assert.deepEqual(allocation.statusPathToAssigned(BOOKING_STATUS.DRIVER_ASSIGNED), []);
  });

  test('never winds a booking past dispatch backwards', () => {
    // Reallocating a driver to a running trip must not rewrite its status to
    // say the driver has not arrived yet.
    assert.deepEqual(allocation.statusPathToAssigned(BOOKING_STATUS.DRIVER_ARRIVED), []);
    assert.deepEqual(allocation.statusPathToAssigned(BOOKING_STATUS.IN_PROGRESS), []);
  });

  test('does nothing from a terminal status', () => {
    assert.deepEqual(allocation.statusPathToAssigned(BOOKING_STATUS.COMPLETED), []);
    assert.deepEqual(allocation.statusPathToAssigned(BOOKING_STATUS.CANCELLED), []);
  });
});

test.describe('assertDriverAllocatable', () => {
  test('accepts an available driver', () => {
    assert.doesNotThrow(() => allocation.assertDriverAllocatable(makeDriver()));
  });

  test('accepts an off-duty driver, because an operator may be rostering ahead', () => {
    assert.doesNotThrow(() =>
      allocation.assertDriverAllocatable(makeDriver({ status: DRIVER_STATUS.OFF_DUTY }))
    );
  });

  test('refuses a driver who has left', () => {
    assert.throws(() => allocation.assertDriverAllocatable(makeDriver({ isActive: false })), {
      code: 'DRIVER_NOT_ACTIVE',
    });
  });

  test('refuses a suspended driver', () => {
    assert.throws(
      () => allocation.assertDriverAllocatable(makeDriver({ status: DRIVER_STATUS.SUSPENDED })),
      { code: 'DRIVER_SUSPENDED' }
    );
  });

  test('refuses an expired licence outright rather than warning', () => {
    assert.throws(
      () =>
        allocation.assertDriverAllocatable(
          makeDriver({ isLicenceExpired: true, licenceExpiryDate: new Date('2024-01-31') })
        ),
      { code: 'DRIVER_LICENCE_EXPIRED' }
    );
  });
});

test.describe('assertBookingAllocatable', () => {
  test('accepts a live booking', () => {
    assert.doesNotThrow(() => allocation.assertBookingAllocatable(makeBooking()));
  });

  for (const status of [BOOKING_STATUS.COMPLETED, BOOKING_STATUS.CANCELLED]) {
    test(`refuses a ${status} booking`, () => {
      assert.throws(
        () => allocation.assertBookingAllocatable(makeBooking({ bookingStatus: status })),
        { code: 'BOOKING_NOT_ALLOCATABLE' }
      );
    });
  }
});

test.describe('driverSnapshot', () => {
  test("prefers the booking's own vehicle over the driver's rostered one", () => {
    // A hire is for a specific car, and that is the plate standing outside.
    const snapshot = allocation.driverSnapshot({
      driver: makeDriver({
        assignedVehicleId: { _id: new mongoose.Types.ObjectId(), name: 'Innova', registrationNumber: 'TN09ZZ9999' },
      }),
      booking: makeBooking(),
      admin: { _id: new mongoose.Types.ObjectId(), username: 'priya' },
    });

    assert.equal(snapshot.vehicleNumber, 'TN01AB1234');
    assert.equal(snapshot.vehicleModel, 'Swift Dzire');
  });

  test("falls back to the driver's vehicle when the booking names none", () => {
    const booking = makeBooking();
    booking.vehicle = null;

    const snapshot = allocation.driverSnapshot({
      driver: makeDriver({
        assignedVehicleId: {
          _id: new mongoose.Types.ObjectId(),
          name: 'Innova',
          registrationNumber: 'TN09ZZ9999',
        },
      }),
      booking,
      admin: { _id: new mongoose.Types.ObjectId(), username: 'priya' },
    });

    assert.equal(snapshot.vehicleNumber, 'TN09ZZ9999');
  });

  test('records the printable driver code and who allocated them', () => {
    const snapshot = allocation.driverSnapshot({
      driver: makeDriver(),
      booking: makeBooking(),
      admin: { _id: new mongoose.Types.ObjectId(), username: 'priya' },
      note: 'Customer asked for an experienced driver',
    });

    assert.equal(snapshot.driverCode, 'DRV-0007');
    assert.equal(snapshot.name, 'Rahul Kumar');
    assert.equal(snapshot.phone, '+919812345678');
    assert.equal(snapshot.allocatedByAdminName, 'priya');
    assert.equal(snapshot.note, 'Customer asked for an experienced driver');
  });

  test('starts with no SMS or email recorded, so an unsent notice is never reported as sent', () => {
    const snapshot = allocation.driverSnapshot({
      driver: makeDriver(),
      booking: makeBooking(),
      admin: { _id: new mongoose.Types.ObjectId(), username: 'priya' },
    });

    assert.equal(snapshot.smsSentAt, null);
    assert.equal(snapshot.smsTo, null);
    assert.equal(snapshot.emailSentAt, null);
    assert.equal(snapshot.emailTo, null);
    assert.equal(snapshot.emailError, null);
  });
});

test.describe('notifyDriverOfAllocation', () => {
  test('emails the allocated driver with From -> To directions and records outcome', async () => {
    const originalSendEmail = emailProvider.sendEmail;
    const originalUpdateOne = Booking.updateOne;
    let sentPayload = null;
    let recordedUpdate = null;

    emailProvider.sendEmail = async (payload) => {
      sentPayload = payload;
      return { mocked: true };
    };
    Booking.updateOne = async (filter, update) => {
      recordedUpdate = { filter, update };
      return { modifiedCount: 1 };
    };

    try {
      const booking = makeBooking();
      const driver = makeDriver({ email: 'driver@example.com' });
      const result = await allocation.notifyDriverOfAllocation(booking, driver);

      assert.equal(result.sent, true);
      assert.equal(result.to, 'driver@example.com');
      assert.equal(sentPayload.to, 'driver@example.com');
      assert.match(sentPayload.subject, /^PP Track: New Trip Assigned - TX-000042$/);
      assert.ok(sentPayload.text.includes('From Location: Gandhipuram'));
      assert.ok(sentPayload.text.includes('To Location: Ooty'));
      assert.ok(sentPayload.text.includes('https://www.google.com/maps/dir/?'));
      assert.equal(recordedUpdate.update.$set['driver.emailTo'], 'driver@example.com');
      assert.ok(recordedUpdate.update.$set['driver.emailSentAt'] instanceof Date);
      assert.equal(recordedUpdate.update.$set['driver.emailError'], null);
    } finally {
      emailProvider.sendEmail = originalSendEmail;
      Booking.updateOne = originalUpdateOne;
    }
  });

  test('skips cleanly when the driver has no email on file', async () => {
    const originalSendEmail = emailProvider.sendEmail;
    const originalUpdateOne = Booking.updateOne;
    let sendCalled = false;

    emailProvider.sendEmail = async () => {
      sendCalled = true;
    };
    Booking.updateOne = async () => ({ modifiedCount: 1 });

    try {
      const result = await allocation.notifyDriverOfAllocation(makeBooking(), makeDriver({ email: null }));
      assert.equal(sendCalled, false);
      assert.equal(result.sent, false);
      assert.equal(result.skipped, true);
    } finally {
      emailProvider.sendEmail = originalSendEmail;
      Booking.updateOne = originalUpdateOne;
    }
  });
});

test.describe('the driver-allocation SMS', () => {
  test('leads with the booking code, then the name and number', () => {
    const booking = makeBooking();
    booking.driver = {
      name: 'Rahul Kumar',
      phone: '+919812345678',
      vehicleNumber: 'TN01AB1234',
      vehicleModel: 'Swift Dzire',
    };

    const message = notificationService.smsTemplates.driverAssigned(booking);

    assert.match(message, /^Booking TX-000042: driver allocated\./);
    assert.ok(message.includes('Rahul Kumar'));
    assert.ok(message.includes('+919812345678'));
    assert.ok(message.includes('TN01AB1234'));
  });

  test('stays inside a single SMS segment', () => {
    // These go out on every allocation, so a message that silently split into
    // two segments would double the operator's cost without anyone noticing.
    const booking = makeBooking();
    booking.driver = {
      name: 'Rahul Kumar',
      phone: '+919812345678',
      vehicleNumber: 'TN01AB1234',
      vehicleModel: 'Swift Dzire',
    };

    assert.ok(
      notificationService.smsTemplates.driverAssigned(booking).length <= 160,
      'the driver SMS must fit one 160-character segment'
    );
  });

  test('still reads when the driver has no number on file', () => {
    const booking = makeBooking();
    booking.driver = { name: 'Rahul Kumar', vehicleModel: 'Swift Dzire' };

    const message = notificationService.smsTemplates.driverAssigned(booking);
    assert.ok(message.includes('Rahul Kumar'));
    assert.ok(!message.includes('undefined'));
    assert.ok(!message.includes('null'));
  });

  test('the in-app notification names the driver and their number too', () => {
    const booking = makeBooking();
    booking.driver = { name: 'Rahul Kumar', phone: '+919812345678' };

    const { title, body } = notificationService.templates.driverAssigned(booking);
    assert.ok(title.length > 0);
    assert.ok(body.includes('Rahul Kumar'));
    assert.ok(body.includes('+919812345678'));
  });
});

test.describe('the allocation request schemas', () => {
  test('require a driver id that could be one', () => {
    assert.equal(schemas.allocateDriverSchema.safeParse({ driverId: 'nope' }).success, false);
    assert.equal(
      schemas.allocateDriverSchema.safeParse({ driverId: '507f1f77bcf86cd799439011' }).success,
      true
    );
  });

  test('strip anything a client tries to decide for itself', () => {
    // The panel says who the driver is. It does not get to say what the booking
    // then claims about them, nor when, nor that the SMS went.
    const parsed = schemas.allocateDriverSchema.parse({
      driverId: '507f1f77bcf86cd799439011',
      note: 'Regular driver',
      assignedAt: '2020-01-01T00:00:00.000Z',
      bookingStatus: 'Completed',
      smsSentAt: '2020-01-01T00:00:00.000Z',
      driverAllocationStatus: 'Allocated',
    });

    assert.deepEqual(Object.keys(parsed).sort(), ['driverId', 'note']);
  });

  test('accept a release with no reason', () => {
    assert.equal(schemas.releaseDriverSchema.safeParse({}).success, true);
  });

  test('offer a driver filter that distinguishes absent from either answer', () => {
    const parse = (value) =>
      schemas.listBookingsQuerySchema.parse({ driverAllocated: value }).driverAllocated;

    assert.equal(parse('true'), true);
    assert.equal(parse('false'), false);
    assert.equal(parse(''), undefined);
    assert.equal(parse(undefined), undefined);
  });
});

test.describe('the vehicle gallery on a booking', () => {
  test('is snapshotted, so a past booking keeps the photos it was shown', () => {
    const json = makeBooking().toPublicJSON();

    assert.deepEqual(json.vehicle.imageUrls, [
      'https://example.test/cover.jpg',
      'https://example.test/side.jpg',
    ]);
    assert.equal(json.vehicle.imageUrl, 'https://example.test/cover.jpg');
  });

  test('is an empty array, not null, on a booking written before it existed', () => {
    const booking = makeBooking();
    booking.vehicle.imageUrls = undefined;

    assert.deepEqual(booking.toPublicJSON().vehicle.imageUrls, []);
  });
});
