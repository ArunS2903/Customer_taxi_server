'use strict';

const mongoose = require('mongoose');

const vehicleImageAssetSchema = new mongoose.Schema(
  {
    contentType: {
      type: String,
      enum: ['image/jpeg', 'image/png', 'image/webp'],
      required: true,
    },
    data: { type: Buffer, required: true, select: false },
  },
  { timestamps: true }
);

module.exports = mongoose.model('VehicleImageAsset', vehicleImageAssetSchema);
