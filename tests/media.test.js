'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test_access_secret_value';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test_refresh_secret_value';
process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/test';
process.env.STORAGE_LOCAL_DIR = process.env.STORAGE_LOCAL_DIR || 'uploads';

const { toPublicUrl, toPublicUrls } = require('../src/utils/media');

/**
 * Image URL normalisation.
 *
 * This exists to fix a specific failure, so the cases are the shapes that were
 * actually in the database: a photo URL built from whichever host the admin
 * happened to upload from. `localhost` to a browser on the operator's desk is
 * the API; `localhost` to the customer's phone is the phone. The photo was
 * never missing, only unreachable - and because `Image.network` has no timeout,
 * the vehicle screen span until the whole request budget ran out.
 */

test.describe('toPublicUrl', () => {
  test('strips the host from a URL this server serves', () => {
    assert.equal(
      toPublicUrl('http://localhost:5000/uploads/vehicles/ab12.jpg'),
      '/uploads/vehicles/ab12.jpg'
    );
  });

  test('strips it whatever host was stored', () => {
    // The stored host could be loopback, a LAN address, a container name or a
    // domain that has since changed. Guessing which of those is "us" is
    // hopeless, so the decision is made on the path instead.
    for (const host of ['localhost:5000', '127.0.0.1:5000', '192.168.1.20:5000', 'old.example.com']) {
      assert.equal(
        toPublicUrl(`http://${host}/uploads/vehicles/ab12.jpg`),
        '/uploads/vehicles/ab12.jpg',
        `${host} should have been reduced to a path`
      );
    }
  });

  test('normalises a path that arrives without a leading slash', () => {
    assert.equal(toPublicUrl('uploads/vehicles/ab12.jpg'), '/uploads/vehicles/ab12.jpg');
  });

  test('leaves an already-relative path alone', () => {
    assert.equal(toPublicUrl('/uploads/vehicles/ab12.jpg'), '/uploads/vehicles/ab12.jpg');
  });

  test('keeps a query string', () => {
    assert.equal(toPublicUrl('http://localhost:5000/uploads/a.jpg?v=2'), '/uploads/a.jpg?v=2');
  });

  test('passes a Cloudinary URL through untouched', () => {
    // Somebody else's origin, already correct, and rewriting it would break it.
    // Its path does not begin with the local mount, which is what tells them
    // apart.
    const url = 'https://res.cloudinary.com/demo/image/upload/v1/travels/vehicles/x.jpg';
    assert.equal(toPublicUrl(url), url);
  });

  test('passes through a remote URL that merely looks similar', () => {
    const url = 'https://cdn.example.com/media/vehicles/x.jpg';
    assert.equal(toPublicUrl(url), url);
  });

  test('returns null for nothing, so a caller can filter rather than render', () => {
    assert.equal(toPublicUrl(''), null);
    assert.equal(toPublicUrl('   '), null);
    assert.equal(toPublicUrl(null), null);
    assert.equal(toPublicUrl(undefined), null);
  });

  test('is idempotent', () => {
    const once = toPublicUrl('http://localhost:5000/uploads/a.jpg');
    assert.equal(toPublicUrl(once), once);
  });

  test('hands back an unparseable value rather than dropping a photo', () => {
    // Erring towards showing something: a URL this function failed to
    // understand is more likely to render than null is.
    assert.equal(toPublicUrl('http://['), 'http://[');
  });
});

test.describe('toPublicUrls', () => {
  test('normalises a list and drops the empties', () => {
    assert.deepEqual(
      toPublicUrls([
        'http://localhost:5000/uploads/a.jpg',
        '',
        null,
        'https://res.cloudinary.com/demo/image/upload/b.jpg',
      ]),
      ['/uploads/a.jpg', 'https://res.cloudinary.com/demo/image/upload/b.jpg']
    );
  });

  test('tolerates anything that is not a list', () => {
    assert.deepEqual(toPublicUrls(null), []);
    assert.deepEqual(toPublicUrls(undefined), []);
    assert.deepEqual(toPublicUrls('nope'), []);
  });
});
