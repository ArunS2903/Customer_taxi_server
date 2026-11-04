'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test_access_secret_value';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test_refresh_secret_value';
process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/test';

const Driver = require('../src/models/Driver');
const schemas = require('../src/validators/driver');
const { DRIVER_STATUS } = require('../src/constants/driver');

/**
 * Driver ID normalisation and the request schemas. No database: the model is
 * only asked about its static and its schema defaults, both of which are pure.
 */

test.describe('Driver.driverIdKeyOf', () => {
  test('ignores punctuation, so DRV0002 and DRV-0002 are one code', () => {
    assert.equal(Driver.driverIdKeyOf('DRV-0002'), 'DRV0002');
    assert.equal(Driver.driverIdKeyOf('drv 0002'), 'DRV0002');
    assert.equal(Driver.driverIdKeyOf('DRV0002'), 'DRV0002');
  });

  test('uppercases', () => {
    assert.equal(Driver.driverIdKeyOf('emp/2231'), 'EMP2231');
  });

  test('is idempotent', () => {
    const once = Driver.driverIdKeyOf('DRV-0007');
    assert.equal(Driver.driverIdKeyOf(once), once);
  });

  test('survives an empty or missing value', () => {
    assert.equal(Driver.driverIdKeyOf(''), '');
    assert.equal(Driver.driverIdKeyOf(undefined), '');
    assert.equal(Driver.driverIdKeyOf(null), '');
  });
});

test.describe('Driver.normaliseDriverId and normaliseLicence', () => {
  test('the stored driver ID keeps its hyphen but loses spaces', () => {
    assert.equal(Driver.normaliseDriverId('drv 0002'), 'DRV0002');
    assert.equal(Driver.normaliseDriverId('drv-0002'), 'DRV-0002');
    assert.equal(Driver.normaliseDriverId(' DRV-0002 '), 'DRV-0002');
  });

  test('a licence number loses spaces and hyphens, like a plate', () => {
    assert.equal(Driver.normaliseLicence('tn-14 2019 0001234'), 'TN1420190001234');
    assert.equal(Driver.normaliseLicence('TN1420190001234'), 'TN1420190001234');
  });

  test('both survive an empty or missing value', () => {
    assert.equal(Driver.normaliseDriverId(undefined), '');
    assert.equal(Driver.normaliseLicence(null), '');
  });
});

test.describe('driver schema normalisation', () => {
  /**
   * The hook rather than the document: `validate()` without a connection still
   * runs pre-validate, which is where the two identifiers are normalised.
   */
  test('strips spaces from the driver ID and derives the key', async () => {
    const driver = new Driver({
      driverId: 'drv 0002',
      fullName: 'Ravi Kumar',
      phone: '+919876543210',
      licenceNumber: 'TN1420190001234',
    });

    await driver.validate();

    assert.equal(driver.driverId, 'DRV0002');
    assert.equal(driver.driverIdKey, 'DRV0002');
  });

  test('keeps the hyphen in a generated code but not in its key', async () => {
    const driver = new Driver({
      driverId: 'DRV-0002',
      fullName: 'Ravi Kumar',
      phone: '+919876543210',
      licenceNumber: 'TN1420190001234',
    });

    await driver.validate();

    assert.equal(driver.driverId, 'DRV-0002');
    assert.equal(driver.driverIdKey, 'DRV0002');
  });

  test('strips spaces and hyphens from the licence number', async () => {
    const driver = new Driver({
      driverId: 'DRV-0001',
      fullName: 'Ravi Kumar',
      phone: '+919876543210',
      licenceNumber: 'tn-14 2019 0001234',
    });

    await driver.validate();

    assert.equal(driver.licenceNumber, 'TN1420190001234');
  });

  test('defaults a new driver to available and employed', () => {
    const driver = new Driver({
      driverId: 'DRV-0001',
      fullName: 'Ravi Kumar',
      phone: '+919876543210',
      licenceNumber: 'TN1420190001234',
    });

    assert.equal(driver.status, DRIVER_STATUS.AVAILABLE);
    assert.equal(driver.isActive, true);
    assert.equal(driver.assignedVehicleId, null);
  });

  test('rejects a phone that is not E.164', async () => {
    const driver = new Driver({
      driverId: 'DRV-0001',
      fullName: 'Ravi Kumar',
      phone: '9876543210',
      licenceNumber: 'TN1420190001234',
    });

    await assert.rejects(() => driver.validate(), /E.164/);
  });

  test('isLicenceExpired reads the date on file', () => {
    const base = {
      driverId: 'DRV-0001',
      fullName: 'Ravi Kumar',
      phone: '+919876543210',
      licenceNumber: 'TN1420190001234',
    };

    assert.equal(new Driver(base).isLicenceExpired, false, 'no date means not expired');
    assert.equal(
      new Driver({ ...base, licenceExpiryDate: new Date('2001-01-01') }).isLicenceExpired,
      true
    );
    assert.equal(
      new Driver({ ...base, licenceExpiryDate: new Date(Date.now() + 86_400_000) })
        .isLicenceExpired,
      false
    );
  });
});

test.describe('createDriverSchema', () => {
  const minimum = {
    fullName: 'Ravi Kumar',
    phone: '9876543210',
    licenceNumber: 'TN1420190001234',
  };

  test('accepts the minimum and leaves the driver ID absent', () => {
    const result = schemas.createDriverSchema.parse(minimum);
    assert.equal(result.driverId, undefined);
    assert.equal(result.status, undefined);
  });

  test('uppercases a supplied driver ID', () => {
    const result = schemas.createDriverSchema.parse({ ...minimum, driverId: 'drv 7' });
    assert.equal(result.driverId, 'DRV7');
  });

  test('refuses a driver ID with unusable punctuation', () => {
    const result = schemas.createDriverSchema.safeParse({ ...minimum, driverId: 'DRV 00/7' });
    assert.equal(result.success, false);
  });

  /**
   * On create a blank optional field means "not given". What matters is that
   * the value is undefined and not `""`: Mongoose leaves an undefined path
   * unset and applies the schema default, while an empty string would be
   * stored as a value - and for `email`, a stored blank or null would defeat
   * the sparse unique index.
   *
   * zod keeps the key itself on the object, so the assertion is about the
   * value rather than key presence.
   */
  test('reads a blank optional field as not given', () => {
    const result = schemas.createDriverSchema.parse({
      ...minimum,
      email: '',
      licenceExpiryDate: '',
      assignedVehicleId: '',
      experienceYears: '',
      city: '',
    });

    assert.equal(result.email, undefined);
    assert.equal(result.licenceExpiryDate, undefined);
    assert.equal(result.assignedVehicleId, undefined);
    assert.equal(result.experienceYears, undefined);
    assert.equal(result.city, undefined);
  });

  test('requires a name, a phone and a licence', () => {
    const result = schemas.createDriverSchema.safeParse({});
    assert.equal(result.success, false);

    const fields = result.error.issues.map((issue) => issue.path.join('.'));
    assert.ok(fields.includes('fullName'));
    assert.ok(fields.includes('phone'));
    assert.ok(fields.includes('licenceNumber'));
  });

  test('refuses a licence number with symbols in it', () => {
    const result = schemas.createDriverSchema.safeParse({
      ...minimum,
      licenceNumber: 'TN14/2019#0001',
    });
    assert.equal(result.success, false);
  });
});

test.describe('updateDriverSchema', () => {
  /**
   * The mirror image of create: here a blank means "clear this", which is the
   * only way an operator can remove a licence expiry date or unassign a car.
   */
  test('reads a blank clearable field as null', () => {
    const result = schemas.updateDriverSchema.parse({
      licenceExpiryDate: '',
      assignedVehicleId: '',
      email: '',
      experienceYears: '',
      alternatePhone: '',
    });

    assert.equal(result.licenceExpiryDate, null);
    assert.equal(result.assignedVehicleId, null);
    assert.equal(result.email, null);
    assert.equal(result.experienceYears, null);
    assert.equal(result.alternatePhone, null);
  });

  test('reads a blank free-text field as an empty string, not null', () => {
    const result = schemas.updateDriverSchema.parse({ city: '', address: '', notes: '' });

    assert.equal(result.city, '');
    assert.equal(result.address, '');
    assert.equal(result.notes, '');
  });

  test('refuses an empty body', () => {
    assert.equal(schemas.updateDriverSchema.safeParse({}).success, false);
  });

  test('still validates the fields it is given', () => {
    assert.equal(schemas.updateDriverSchema.safeParse({ email: 'nope' }).success, false);
    assert.equal(schemas.updateDriverSchema.safeParse({ status: 'napping' }).success, false);
    assert.equal(schemas.updateDriverSchema.safeParse({ experienceYears: 99 }).success, false);
  });
});

test.describe('listDriversQuerySchema', () => {
  test('defaults the page, size and sort', () => {
    const result = schemas.listDriversQuerySchema.parse({});
    assert.deepEqual(
      { page: result.page, limit: result.limit, sortBy: result.sortBy, sortDir: result.sortDir },
      { page: 1, limit: 20, sortBy: 'createdAt', sortDir: 'desc' }
    );
  });

  test('coerces the unassigned flag from a query string', () => {
    assert.equal(schemas.listDriversQuerySchema.parse({ unassigned: 'true' }).unassigned, true);
    assert.equal(schemas.listDriversQuerySchema.parse({ unassigned: 'false' }).unassigned, false);
    assert.equal(schemas.listDriversQuerySchema.parse({}).unassigned, undefined);
  });

  test('caps the page size, so a client cannot ask for the whole roster', () => {
    assert.equal(schemas.listDriversQuerySchema.safeParse({ limit: 500 }).success, false);
  });

  test('refuses a sort field that is not indexed for it', () => {
    assert.equal(schemas.listDriversQuerySchema.safeParse({ sortBy: 'notes' }).success, false);
  });
});
