'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const validators = require('../src/validators');
const adminValidators = require('../src/validators/admin');
const driverValidators = require('../src/validators/driver');
const vehicleValidators = require('../src/validators/vehicle');

function messageFor(result, field) {
  return result.error.issues.find((issue) => issue.path[0] === field)?.message;
}

test('Zod v4 preserves custom request validation messages', () => {
  assert.equal(
    messageFor(validators.registerSchema.safeParse({}), 'fullName'),
    'Full name is required.'
  );
  assert.equal(
    messageFor(
      validators.sendOtpSchema.safeParse({ phone: '9876543210', purpose: 'invalid' }),
      'purpose'
    ),
    'Purpose must be one of: register, login, verify_phone, verify_email, reset_password.'
  );
  assert.equal(
    messageFor(adminValidators.updateAdminStatusSchema.safeParse({ status: 'invalid' }), 'status'),
    'Status must be one of: pending, active, blocked.'
  );
  assert.equal(
    messageFor(
      driverValidators.createDriverSchema.safeParse({
        fullName: 'Test Driver',
        phone: '+919876543210',
        licenceNumber: 'ABC123',
        experienceYears: 'not-a-number',
      }),
      'experienceYears'
    ),
    'Years of experience must be a number.'
  );
});

test('required vehicle numbers distinguish missing values from invalid numbers', () => {
  const vehicle = {
    name: 'Car',
    brand: 'Brand',
    model: 'Model',
    category: 'car',
    registrationNumber: 'ABCD',
    seatingCapacity: '4',
    fuelType: 'petrol',
    transmission: 'manual',
    pricePerDay: '100',
  };

  assert.equal(
    messageFor(vehicleValidators.createVehicleSchema.safeParse(vehicle), 'year'),
    'Year is required.'
  );
  assert.equal(
    messageFor(
      vehicleValidators.createVehicleSchema.safeParse({ ...vehicle, year: 'not-a-number' }),
      'year'
    ),
    'Year must be a number.'
  );
});

test('registerSchema allows passwordless mobile registration and requires password for email-only registration', () => {
  const mobileOnly = validators.registerSchema.safeParse({
    fullName: 'Arun Kumar',
    phone: '+919876543210',
    verificationToken: 'token-123456',
  });
  assert.equal(mobileOnly.success, true);

  const emailOnlyWithoutPassword = validators.registerSchema.safeParse({
    fullName: 'Arun Kumar',
    email: 'arun@example.com',
  });
  assert.equal(emailOnlyWithoutPassword.success, false);
  assert.equal(messageFor(emailOnlyWithoutPassword, 'password'), 'Password is required.');
});

test('createBookingSchema accepts customer_web/customer_app sources and rejects unknown values', () => {
  const startAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  const endAt = new Date(Date.now() + 26 * 60 * 60 * 1000).toISOString();
  const base = {
    vehicleId: '507f1f77bcf86cd799439011',
    startAt,
    endAt,
    pickup: { address: 'Gandhipuram', latitude: 11.0168, longitude: 76.9558 },
    destination: { address: 'Ooty', latitude: 11.4102, longitude: 76.695 },
    paymentMethod: 'Cash',
  };

  assert.equal(validators.createBookingSchema.safeParse(base).success, true);
  assert.equal(
    validators.createBookingSchema.safeParse({ ...base, source: 'customer_web' }).data.source,
    'customer_web'
  );
  assert.equal(
    validators.createBookingSchema.safeParse({ ...base, source: 'customer_app' }).data.source,
    'customer_app'
  );
  assert.equal(
    validators.createBookingSchema.safeParse({ ...base, source: 'call_order' }).success,
    false
  );
});
