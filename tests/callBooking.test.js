'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test_access_secret_value';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test_refresh_secret_value';
process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/test';

const Customer = require('../src/models/Customer');
const Booking = require('../src/models/Booking');
const callBookingService = require('../src/services/callBooking.service');
const {
  createCallBookingSchema,
  identifyCustomerQuerySchema,
} = require('../src/validators/callBooking');

test.describe('callBooking validators', () => {
  test('accepts valid call order booking payload with required 6 fields', () => {
    const parsed = createCallBookingSchema.safeParse({
      customerName: 'Arun Kumar',
      customerPhone: '9876543210',
      fromDate: '2026-12-15',
      returnDate: '2026-12-17',
      pickupTime: '09:30',
      destinationAddress: 'Ooty, Tamil Nadu',
    });

    assert.equal(parsed.success, true);
    assert.equal(parsed.data.customerName, 'Arun Kumar');
    assert.equal(parsed.data.pickupTime, '09:30');
  });

  test('rejects returnDate earlier than fromDate', () => {
    const parsed = createCallBookingSchema.safeParse({
      customerName: 'Arun Kumar',
      customerPhone: '9876543210',
      fromDate: '2026-12-18',
      returnDate: '2026-12-15',
      pickupTime: '09:30',
      destinationAddress: 'Ooty',
    });

    assert.equal(parsed.success, false);
    assert.match(parsed.error.issues[0].message, /on or after/i);
  });

  test('rejects invalid pickup time format', () => {
    const parsed = createCallBookingSchema.safeParse({
      customerName: 'Arun Kumar',
      customerPhone: '9876543210',
      fromDate: '2026-12-15',
      returnDate: '2026-12-15',
      pickupTime: '25:99',
      destinationAddress: 'Ooty',
    });

    assert.equal(parsed.success, false);
  });

  test('identifyCustomerQuerySchema requires non-empty phone', () => {
    assert.equal(identifyCustomerQuerySchema.safeParse({ phone: '' }).success, false);
    assert.equal(identifyCustomerQuerySchema.safeParse({ phone: '9876543210' }).success, true);
  });
});

test.describe('parseCallOrderDates', () => {
  test('builds startAt and endAt and computes billable days', () => {
    const { startAt, endAt, days } = callBookingService.parseCallOrderDates({
      fromDate: '2026-12-15',
      returnDate: '2026-12-17',
      pickupTime: '08:45',
    });

    assert.equal(startAt.getFullYear(), 2026);
    assert.equal(startAt.getMonth(), 11);
    assert.equal(startAt.getDate(), 15);
    assert.equal(startAt.getHours(), 8);
    assert.equal(startAt.getMinutes(), 45);
    assert.ok(endAt.getTime() > startAt.getTime());
    assert.equal(days, 3);
  });

  test('handles same-day late-night pickup without endAt <= startAt', () => {
    const { startAt, endAt, days } = callBookingService.parseCallOrderDates({
      fromDate: '2026-12-15',
      returnDate: '2026-12-15',
      pickupTime: '23:59',
    });

    assert.ok(endAt.getTime() > startAt.getTime());
    assert.equal(days, 1);
  });
});

test.describe('resolveOrCreateCustomer (no duplicate customer accounts)', () => {
  test('reuses existing customer matched by normalized phone number', async () => {
    const originalFindOne = Customer.findOne;
    const originalCreate = Customer.create;
    const existingCustomer = {
      _id: new mongoose.Types.ObjectId(),
      fullName: 'Priya Sharma',
      phone: '+919876543210',
    };
    let createCalled = false;

    Customer.findOne = async (query) => {
      assert.equal(query.phone, '+919876543210');
      return existingCustomer;
    };
    Customer.create = async () => {
      createCalled = true;
      throw new Error('Should not create a duplicate customer');
    };

    try {
      const result = await callBookingService.resolveOrCreateCustomer({
        customerName: 'Priya S',
        customerPhone: '0 98765-43210',
      });
      assert.equal(result.isNewCustomer, false);
      assert.equal(result.customer._id, existingCustomer._id);
      assert.equal(result.normalizedPhone, '+919876543210');
      assert.equal(createCalled, false);
    } finally {
      Customer.findOne = originalFindOne;
      Customer.create = originalCreate;
    }
  });

  test('creates a single customer when phone is new and handles 11000 race cleanly', async () => {
    const originalFindOne = Customer.findOne;
    const originalCreate = Customer.create;
    const racedCustomer = {
      _id: new mongoose.Types.ObjectId(),
      fullName: 'Karthik',
      phone: '+919123456789',
    };
    let lookupCount = 0;

    Customer.findOne = async () => {
      lookupCount += 1;
      return lookupCount === 1 ? null : racedCustomer;
    };
    Customer.create = async () => {
      const err = new Error('Duplicate phone');
      err.code = 11000;
      throw err;
    };

    try {
      const result = await callBookingService.resolveOrCreateCustomer({
        customerName: 'Karthik',
        customerPhone: '9123456789',
      });
      assert.equal(result.isNewCustomer, false);
      assert.equal(result.customer._id, racedCustomer._id);
    } finally {
      Customer.findOne = originalFindOne;
      Customer.create = originalCreate;
    }
  });
});

test.describe('getCustomerHistory', () => {
  test('aggregates repeat booking counts, unique destinations, and pickup dates/times', async () => {
    const originalFindById = Customer.findById;
    const originalBookingFind = Booking.find;

    const cid = new mongoose.Types.ObjectId();
    Customer.findById = async () => ({
      _id: cid,
      fullName: 'Meena R',
      phone: '+919876500001',
      email: null,
      status: 'active',
      createdAt: new Date('2026-10-01T10:00:00Z'),
    });

    const mockBookings = [
      {
        _id: new mongoose.Types.ObjectId(),
        bookingCode: 'TX-000102',
        source: 'call_order',
        bookingType: 'hire',
        customerName: 'Meena R',
        customerPhone: '+919876500001',
        pickup: { address: 'Coimbatore' },
        destination: { address: 'Ooty' },
        hire: { startAt: new Date('2026-12-10T09:30:00Z'), endAt: new Date('2026-12-12T23:59:59Z'), days: 3 },
        pickupTime: '09:30',
        scheduledAt: new Date('2026-12-10T09:30:00Z'),
        vehicleTypeName: 'Call Order',
        vehicle: null,
        estimatedFare: 4500,
        finalFare: null,
        displayFare: 4500,
        fareBreakdown: { currencySymbol: '₹' },
        bookingStatus: 'Confirmed',
        paymentMethod: 'Cash',
        paymentStatus: 'Unpaid',
        isDriverAllocated: false,
        driver: null,
        createdAt: new Date('2026-12-09T12:00:00Z'),
      },
      {
        _id: new mongoose.Types.ObjectId(),
        bookingCode: 'TX-000080',
        source: 'call_order',
        bookingType: 'hire',
        customerName: 'Meena R',
        customerPhone: '+919876500001',
        pickup: { address: 'Coimbatore' },
        destination: { address: 'Mysore' },
        hire: { startAt: new Date('2026-11-05T07:00:00Z'), endAt: new Date('2026-11-06T23:59:59Z'), days: 2 },
        pickupTime: '07:00',
        scheduledAt: new Date('2026-11-05T07:00:00Z'),
        vehicleTypeName: 'SUV',
        vehicle: { name: 'Innova', registrationNumber: 'TN38AB1234' },
        estimatedFare: 6000,
        finalFare: 6000,
        displayFare: 6000,
        fareBreakdown: { currencySymbol: '₹' },
        bookingStatus: 'Completed',
        paymentMethod: 'Cash',
        paymentStatus: 'Paid',
        isDriverAllocated: true,
        driver: { name: 'Ramesh', phone: '+919876511111' },
        createdAt: new Date('2026-11-01T10:00:00Z'),
      },
    ];

    Booking.find = () => ({
      sort: async () => mockBookings,
    });

    try {
      const history = await callBookingService.getCustomerHistory(cid.toString());
      assert.equal(history.stats.totalBookings, 2);
      assert.equal(history.stats.callOrderBookings, 2);
      assert.equal(history.stats.completedBookings, 1);
      assert.equal(history.stats.activeBookings, 1);
      assert.deepEqual(history.stats.uniqueDestinations, ['Ooty', 'Mysore']);
      assert.equal(history.stats.lastPickupTime, '09:30');
      assert.equal(history.bookings.length, 2);
      assert.equal(history.bookings[0].bookingCode, 'TX-000102');
      assert.equal(history.bookings[1].driverName, 'Ramesh');
    } finally {
      Customer.findById = originalFindById;
      Booking.find = originalBookingFind;
    }
  });
});
