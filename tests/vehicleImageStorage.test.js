'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.STORAGE_PROVIDER = 'database';
process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'test_access_secret_value';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test_refresh_secret_value';
process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/test';

const mongoose = require('mongoose');
const { env } = require('../src/config/env');
const VehicleImageAsset = require('../src/models/VehicleImageAsset');
const storage = require('../src/services/storage.service');
const publicController = require('../src/controllers/public.controller');

function pngFixture() {
  const buffer = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer);
  buffer.writeUInt32BE(13, 8);
  buffer.write('IHDR', 12, 'ascii');
  buffer.writeUInt32BE(640, 16);
  buffer.writeUInt32BE(480, 20);
  return buffer;
}

test('database image storage writes bytes to Mongo and returns a public API URL', async () => {
  const originalCreate = VehicleImageAsset.create;
  const originalProvider = env.storage.provider;
  const id = new mongoose.Types.ObjectId();
  const data = pngFixture();

  env.storage.provider = 'local';
  VehicleImageAsset.create = async (document) => {
    assert.deepEqual(document.data, data);
    assert.equal(document.contentType, 'image/png');
    return { _id: id };
  };

  try {
    const stored = await storage.uploadImage(data, 'image/png');

    assert.equal(stored.url, `/api/v1/public/vehicle-images/${id}`);
    assert.equal(stored.storageKey, id.toString());
    assert.equal(stored.provider, 'database');
    assert.equal(stored.bytes, data.length);
  } finally {
    VehicleImageAsset.create = originalCreate;
    env.storage.provider = originalProvider;
  }
});

test('database image deletion removes the image asset document', async () => {
  const originalDeleteOne = VehicleImageAsset.deleteOne;
  const id = new mongoose.Types.ObjectId();
  let deletedId;

  VehicleImageAsset.deleteOne = async (filter) => {
    deletedId = filter._id;
    return { deletedCount: 1 };
  };

  try {
    assert.equal(
      await storage.deleteImage({ provider: 'database', storageKey: id.toString() }),
      true
    );
    assert.equal(deletedId, id.toString());
  } finally {
    VehicleImageAsset.deleteOne = originalDeleteOne;
  }
});

test('public image endpoint returns the stored bytes with the correct headers', async () => {
  const originalFindById = VehicleImageAsset.findById;
  const data = pngFixture();
  const id = new mongoose.Types.ObjectId();

  VehicleImageAsset.findById = () => ({
    select: async () => ({ contentType: 'image/png', data }),
  });

  try {
    const response = await new Promise((resolve, reject) => {
      const res = {
        set(headers) {
          this.headers = headers;
        },
        send(body) {
          resolve({ headers: this.headers, body });
        },
      };

      publicController.getVehicleImage({ params: { imageId: id.toString() } }, res, reject);
    });

    assert.deepEqual(response.body, data);
    assert.equal(response.headers['Content-Type'], 'image/png');
    assert.equal(response.headers['Content-Length'], data.length);
    assert.equal(response.headers['Cross-Origin-Resource-Policy'], 'cross-origin');
  } finally {
    VehicleImageAsset.findById = originalFindById;
  }
});
