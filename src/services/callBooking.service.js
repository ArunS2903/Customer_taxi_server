'use strict';

const mongoose = require('mongoose');
const Booking = require('../models/Booking');
const Customer = require('../models/Customer');
const ApiError = require('../utils/ApiError');
const logger = require('../config/logger');
const { normalizePhone } = require('../utils/phone');
const bookingService = require('./booking.service');
const hireService = require('./hire.service');
const paymentService = require('./payment.service');
const adminNotificationService = require('./adminNotification.service');
const socket = require('./socket');
const {
  BOOKING_STATUS,
  BOOKING_TYPE,
  CUSTOMER_STATUS,
  PAYMENT_METHOD,
  PAYMENT_STATUS,
  TERMINAL_STATUSES,
} = require('../constants/domain');

const CALL_ORDER_SOURCE = 'call_order';

/**
 * Combines `fromDate` ("YYYY-MM-DD"), `returnDate` ("YYYY-MM-DD"), and
 * `pickupTime` ("HH:MM") into concrete Date instances and billable days.
 */
function parseCallOrderDates({ fromDate, returnDate, pickupTime }) {
  const [fy, fm, fd] = fromDate.split('-').map(Number);
  const [ry, rm, rd] = returnDate.split('-').map(Number);
  const [hh, mm] = pickupTime.split(':').map(Number);

  const startAt = new Date(fy, fm - 1, fd, hh, mm, 0, 0);
  let endAt = new Date(ry, rm - 1, rd, 23, 59, 59, 999);

  if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime())) {
    throw ApiError.badRequest('Enter valid From and Return dates.', 'INVALID_CALL_DATES');
  }

  if (returnDate < fromDate) {
    throw ApiError.badRequest(
      'Return date must be on or after the From date.',
      'INVALID_CALL_DATES',
      { field: 'returnDate' }
    );
  }

  // Ensure endAt is strictly after startAt even if pickupTime is 23:59 on a same-day trip.
  if (endAt.getTime() <= startAt.getTime()) {
    endAt = new Date(startAt.getTime() + 60 * 60 * 1000);
  }

  const days = hireService.billableDays(startAt, endAt);
  return { startAt, endAt, days };
}

/**
 * Resolves an existing Customer by normalized phone (primary) or explicit
 * customerId, or creates one new Customer record if none exists.
 *
 * Never creates a duplicate Customer profile for the same contact number.
 */
async function resolveOrCreateCustomer({ customerId, customerName, customerPhone }) {
  const normalizedPhone = normalizePhone(customerPhone);

  // Always match by normalized phone first so duplicate customer profiles are impossible.
  const existingByPhone = await Customer.findOne({ phone: normalizedPhone });
  if (existingByPhone) {
    return { customer: existingByPhone, normalizedPhone, isNewCustomer: false };
  }

  if (customerId) {
    if (!mongoose.isValidObjectId(customerId)) {
      throw ApiError.notFound('Customer not found.', 'CUSTOMER_NOT_FOUND');
    }
    const existingById = await Customer.findById(customerId);
    if (!existingById) {
      throw ApiError.notFound('Customer not found.', 'CUSTOMER_NOT_FOUND');
    }
    return { customer: existingById, normalizedPhone, isNewCustomer: false };
  }

  try {
    const created = await Customer.create({
      fullName: customerName.trim(),
      phone: normalizedPhone,
      phoneVerified: false,
      status: CUSTOMER_STATUS.ACTIVE,
    });
    return { customer: created, normalizedPhone, isNewCustomer: true };
  } catch (err) {
    if (err.code === 11000) {
      const raced = await Customer.findOne({ phone: normalizedPhone });
      if (raced) {
        return { customer: raced, normalizedPhone, isNewCustomer: false };
      }
    }
    throw err;
  }
}

/** Serializes a single booking document for the customer booking history view. */
function serializeHistoryBooking(booking) {
  return {
    id: booking._id.toString(),
    bookingCode: booking.bookingCode,
    source: booking.source || 'customer_app',
    bookingType: booking.bookingType || BOOKING_TYPE.TRIP,
    customerName: booking.customerName,
    customerPhone: booking.customerPhone || null,
    pickupAddress: booking.pickup?.address || '',
    destinationAddress: booking.destination?.address || '',
    fromDate: booking.hire?.startAt || booking.scheduledAt || booking.createdAt,
    returnDate: booking.hire?.endAt || null,
    pickupTime: booking.pickupTime || null,
    scheduledAt: booking.scheduledAt || null,
    days: booking.hire?.days || null,
    vehicleTypeName: booking.vehicleTypeName || '',
    vehicleName: booking.vehicle?.name || null,
    registrationNumber: booking.vehicle?.registrationNumber || null,
    estimatedFare: booking.estimatedFare,
    finalFare: booking.finalFare,
    displayFare: booking.displayFare,
    currencySymbol: booking.fareBreakdown?.currencySymbol || '₹',
    bookingStatus: booking.bookingStatus,
    paymentMethod: booking.paymentMethod,
    paymentStatus: booking.paymentStatus,
    driverName: booking.isDriverAllocated ? booking.driver?.name || null : null,
    driverPhone: booking.isDriverAllocated ? booking.driver?.phone || null : null,
    specialInstructions: booking.specialInstructions || null,
    createdAt: booking.createdAt,
  };
}

/**
 * Fetches a customer's profile, summary statistics, and complete booking
 * history (including both Call Order and mobile app bookings).
 */
async function getCustomerHistory(customerId) {
  if (!mongoose.isValidObjectId(customerId)) {
    throw ApiError.notFound('Customer not found.', 'CUSTOMER_NOT_FOUND');
  }

  const customer = await Customer.findById(customerId);
  if (!customer) {
    throw ApiError.notFound('Customer not found.', 'CUSTOMER_NOT_FOUND');
  }

  const bookings = await Booking.find({ customerId: customer._id }).sort({ createdAt: -1 });

  const uniqueDestinations = [];
  const seenDestinations = new Set();
  let completedBookings = 0;
  let cancelledBookings = 0;
  let activeBookings = 0;
  let callOrderBookings = 0;
  let totalSpent = 0;

  for (const b of bookings) {
    if (b.source === CALL_ORDER_SOURCE) callOrderBookings += 1;
    if (b.bookingStatus === BOOKING_STATUS.COMPLETED) completedBookings += 1;
    else if (b.bookingStatus === BOOKING_STATUS.CANCELLED) cancelledBookings += 1;
    else if (!TERMINAL_STATUSES.includes(b.bookingStatus)) activeBookings += 1;

    if (b.bookingStatus !== BOOKING_STATUS.CANCELLED) {
      totalSpent += Number(b.displayFare || 0);
    }

    const dest = (b.destination?.address || '').trim();
    if (dest) {
      const normalizedDest = dest.toLowerCase();
      if (!seenDestinations.has(normalizedDest)) {
        seenDestinations.add(normalizedDest);
        uniqueDestinations.push(dest);
      }
    }
  }

  const latest = bookings[0] || null;

  return {
    customer: {
      id: customer._id.toString(),
      fullName: customer.fullName,
      phone: customer.phone || null,
      email: customer.email || null,
      status: customer.status,
      createdAt: customer.createdAt,
    },
    stats: {
      totalBookings: bookings.length,
      callOrderBookings,
      appBookings: bookings.length - callOrderBookings,
      completedBookings,
      cancelledBookings,
      activeBookings,
      totalSpent: Math.round(totalSpent),
      uniqueDestinations,
      lastBookedAt: latest?.createdAt || null,
      lastDestination: latest?.destination?.address || null,
      lastPickupDate: latest?.hire?.startAt || latest?.scheduledAt || null,
      lastPickupTime: latest?.pickupTime || null,
    },
    bookings: bookings.map(serializeHistoryBooking),
  };
}

/**
 * Looks up a customer by phone number as the admin types it, returning their
 * profile and complete booking history when matched.
 */
async function identifyByPhone(rawPhone) {
  let normalizedPhone = null;
  try {
    normalizedPhone = normalizePhone(rawPhone);
  } catch {
    return {
      found: false,
      validPhone: false,
      normalizedPhone: null,
      customer: null,
      stats: null,
      bookings: [],
    };
  }

  const customer = await Customer.findOne({ phone: normalizedPhone });
  if (!customer) {
    return {
      found: false,
      validPhone: true,
      normalizedPhone,
      customer: null,
      stats: null,
      bookings: [],
    };
  }

  const history = await getCustomerHistory(customer._id);
  return {
    found: true,
    validPhone: true,
    normalizedPhone,
    ...history,
  };
}

/**
 * Searches existing customers by name or phone number and includes their
 * booking counts and most recent trip details.
 */
async function searchCustomers({ q = '', limit = 8 }) {
  const trimmed = String(q || '').trim();
  const query = {};

  if (trimmed) {
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const digitsOnly = trimmed.replace(/\D/g, '');
    const or = [{ fullName: new RegExp(escaped, 'i') }, { phone: new RegExp(escaped, 'i') }];
    if (digitsOnly.length >= 3) {
      or.push({ phone: new RegExp(digitsOnly) });
    }
    query.$or = or;
  }

  const customers = await Customer.find(query)
    .sort({ updatedAt: -1, createdAt: -1 })
    .limit(limit)
    .lean();

  if (!customers.length) return [];

  const customerIds = customers.map((c) => c._id);
  const bookingAgg = await Booking.aggregate([
    { $match: { customerId: { $in: customerIds } } },
    { $sort: { createdAt: -1 } },
    {
      $group: {
        _id: '$customerId',
        totalBookings: { $sum: 1 },
        callOrderBookings: {
          $sum: { $cond: [{ $eq: ['$source', CALL_ORDER_SOURCE] }, 1, 0] },
        },
        lastBookedAt: { $first: '$createdAt' },
        lastDestination: { $first: '$destination.address' },
        lastPickupDate: { $first: { $ifNull: ['$hire.startAt', '$scheduledAt'] } },
        lastPickupTime: { $first: '$pickupTime' },
      },
    },
  ]);

  const statsMap = new Map(bookingAgg.map((row) => [row._id.toString(), row]));

  return customers.map((c) => {
    const stat = statsMap.get(c._id.toString());
    return {
      id: c._id.toString(),
      fullName: c.fullName,
      phone: c.phone || null,
      email: c.email || null,
      status: c.status,
      totalBookings: stat?.totalBookings || 0,
      callOrderBookings: stat?.callOrderBookings || 0,
      lastBookedAt: stat?.lastBookedAt || null,
      lastDestination: stat?.lastDestination || null,
      lastPickupDate: stat?.lastPickupDate || null,
      lastPickupTime: stat?.lastPickupTime || null,
    };
  });
}

/**
 * Lists customers with aggregated booking statistics (for browsing repeat
 * customers and inspecting their full booking histories).
 */
async function listCustomersWithBookings({ page = 1, limit = 20, search = '', onlyRepeat = false }) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
  const skip = (safePage - 1) * safeLimit;

  const customerFilter = {};
  const trimmed = String(search || '').trim();
  if (trimmed) {
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const digitsOnly = trimmed.replace(/\D/g, '');
    const or = [{ fullName: new RegExp(escaped, 'i') }, { phone: new RegExp(escaped, 'i') }];
    if (digitsOnly.length >= 3) {
      or.push({ phone: new RegExp(digitsOnly) });
    }
    customerFilter.$or = or;
  }

  const pipeline = [
    ...(Object.keys(customerFilter).length ? [{ $match: customerFilter }] : []),
    {
      $lookup: {
        from: 'bookings',
        let: { cid: '$_id' },
        pipeline: [
          { $match: { $expr: { $eq: ['$customerId', '$$cid'] } } },
          { $sort: { createdAt: -1 } },
          {
            $project: {
              bookingCode: 1,
              source: 1,
              destination: 1,
              hire: 1,
              scheduledAt: 1,
              pickupTime: 1,
              bookingStatus: 1,
              createdAt: 1,
            },
          },
        ],
        as: 'bookings',
      },
    },
    {
      $addFields: {
        totalBookings: { $size: '$bookings' },
        callOrderBookings: {
          $size: {
            $filter: {
              input: '$bookings',
              as: 'b',
              cond: { $eq: ['$$b.source', CALL_ORDER_SOURCE] },
            },
          },
        },
        latestBooking: { $arrayElemAt: ['$bookings', 0] },
      },
    },
    {
      $match: onlyRepeat ? { totalBookings: { $gte: 2 } } : { totalBookings: { $gte: 1 } },
    },
    { $sort: { 'latestBooking.createdAt': -1, createdAt: -1 } },
    {
      $facet: {
        items: [
          { $skip: skip },
          { $limit: safeLimit },
          {
            $project: {
              _id: 1,
              fullName: 1,
              phone: 1,
              email: 1,
              status: 1,
              createdAt: 1,
              totalBookings: 1,
              callOrderBookings: 1,
              lastBookedAt: '$latestBooking.createdAt',
              lastBookingCode: '$latestBooking.bookingCode',
              lastDestination: '$latestBooking.destination.address',
              lastPickupDate: {
                $ifNull: ['$latestBooking.hire.startAt', '$latestBooking.scheduledAt'],
              },
              lastReturnDate: '$latestBooking.hire.endAt',
              lastPickupTime: '$latestBooking.pickupTime',
              destinations: {
                $slice: [
                  {
                    $map: {
                      input: '$bookings',
                      as: 'b',
                      in: '$$b.destination.address',
                    },
                  },
                  5,
                ],
              },
            },
          },
        ],
        meta: [{ $count: 'total' }],
      },
    },
  ];

  const [result] = await Customer.aggregate(pipeline);
  const rawItems = result?.items || [];
  const total = result?.meta?.[0]?.total || 0;

  return {
    items: rawItems.map((row) => ({
      id: row._id.toString(),
      fullName: row.fullName,
      phone: row.phone || null,
      email: row.email || null,
      status: row.status,
      createdAt: row.createdAt,
      totalBookings: row.totalBookings,
      callOrderBookings: row.callOrderBookings,
      lastBookedAt: row.lastBookedAt || null,
      lastBookingCode: row.lastBookingCode || null,
      lastDestination: row.lastDestination || null,
      lastPickupDate: row.lastPickupDate || null,
      lastReturnDate: row.lastReturnDate || null,
      lastPickupTime: row.lastPickupTime || null,
      recentDestinations: [...new Set((row.destinations || []).filter(Boolean))],
    })),
    total,
    page: safePage,
    limit: safeLimit,
  };
}

/**
 * Creates a Call Order Booking and links it to the resolved (or newly created)
 * Customer profile. Each ride is always stored as a separate Booking document.
 */
async function createCallBooking({ admin, payload }) {
  const {
    customerId,
    customerName,
    customerPhone,
    fromDate,
    returnDate,
    pickupTime,
    destinationAddress,
    pickupAddress,
    vehicleId,
    estimatedFare,
    paymentMethod = PAYMENT_METHOD.CASH,
    bookingStatus = BOOKING_STATUS.CONFIRMED,
    specialInstructions,
  } = payload;

  const { startAt, endAt, days } = parseCallOrderDates({ fromDate, returnDate, pickupTime });
  const { customer, normalizedPhone, isNewCustomer } = await resolveOrCreateCustomer({
    customerId,
    customerName,
    customerPhone,
  });

  const previousBookingsCount = await Booking.countDocuments({ customerId: customer._id });

  let vehicle = null;
  let category = { id: null, name: 'Call Order', code: 'CALL' };
  let vehicleSnapshot = null;

  if (vehicleId) {
    vehicle = await hireService.findVehicleOr404(vehicleId);
    hireService.assertVehicleHireable(vehicle);
    const clashes = await hireService.conflictingDays(vehicle._id, startAt, endAt);
    if (clashes.length) {
      throw ApiError.conflict(
        `${vehicle.name} is already booked on ${clashes.map((c) => c.day).join(', ')}. Choose another vehicle or date range.`,
        'VEHICLE_ALREADY_BOOKED',
        { conflictingDays: clashes.map((c) => c.day) }
      );
    }
    category = hireService.categoryLabel(vehicle);
    vehicleSnapshot = hireService.vehicleSnapshot(vehicle);
  }

  const currency = vehicle?.currency || 'INR';
  const currencySymbol = vehicle?.currencySymbol || '₹';

  const hasExplicitFare = estimatedFare !== undefined && estimatedFare !== null;
  const dailyRate = vehicle ? hireService.roundMoney(vehicle.pricePerDay || 0) : 0;
  const securityDeposit = vehicle ? hireService.roundMoney(vehicle.securityDeposit || 0) : 0;
  const hireCharge = hasExplicitFare
    ? hireService.roundMoney(estimatedFare)
    : vehicle
      ? hireService.roundMoney(dailyRate * days)
      : 0;

  const hire = {
    startAt,
    endAt,
    days,
    dailyRate: hasExplicitFare && days > 0 ? Math.round(hireCharge / days) : dailyRate,
    hireCharge,
    securityDeposit: hasExplicitFare ? 0 : securityDeposit,
  };

  const fareBreakdown = hireService.hireFareBreakdown({
    hire,
    currency,
    currencySymbol,
  });

  const contact = await bookingService.activeBusinessContact();
  const bookingId = new mongoose.Types.ObjectId();
  let bookingCode = await bookingService.nextBookingCode();
  const now = new Date();

  if (vehicle) {
    await hireService.claimPeriod({
      vehicleId: vehicle._id,
      startAt,
      endAt,
      bookingId,
      bookingCode,
      customerId: customer._id,
    });
  }

  const doc = {
    _id: bookingId,
    bookingCode,
    bookingType: BOOKING_TYPE.HIRE,

    customerId: customer._id,
    customerName: customerName.trim(),
    customerPhone: normalizedPhone,
    customerEmail: customer.email || undefined,

    vehicleId: vehicle ? vehicle._id : null,
    vehicle: vehicleSnapshot,
    hire,

    vehicleTypeId: category.id || null,
    vehicleTypeName: category.name,
    vehicleTypeCode: category.code || undefined,

    pickup: {
      address: (pickupAddress || 'Phone / Dispatch Pickup').trim(),
      latitude: 0,
      longitude: 0,
    },
    destination: {
      address: destinationAddress.trim(),
      latitude: 0,
      longitude: 0,
    },

    distanceKm: 0,
    durationMinutes: 0,
    routePolyline: null,
    distanceSource: 'call_order',

    estimatedFare: fareBreakdown.total,
    finalFare: null,
    fareBreakdown,

    bookingStatus,
    statusHistory: [
      {
        status: bookingStatus,
        at: now,
        byRole: 'admin',
        byId: admin._id.toString(),
        note: `Call order booking created by ${admin.name || admin.username}.`,
      },
    ],

    paymentMethod,
    paymentStatus: PAYMENT_STATUS.UNPAID,
    payment: paymentService.initialPayment({
      amount: fareBreakdown.total,
      currency,
      currencySymbol,
      method: paymentMethod,
      bookingCode,
    }),

    scheduledAt: startAt,
    pickupTime: pickupTime.trim(),
    specialInstructions: specialInstructions ? specialInstructions.trim() : undefined,
    businessContactSnapshot: contact ? contact.toSnapshot() : null,
    source: CALL_ORDER_SOURCE,
  };

  let booking;
  try {
    booking = await Booking.create(doc);
  } catch (err) {
    if (err.code === 11000 && err.keyPattern?.bookingCode) {
      doc.bookingCode = await bookingService.nextBookingCode();
      booking = await Booking.create(doc);
    } else {
      if (vehicle) {
        await hireService.releasePeriod(bookingId).catch(() => {});
      }
      throw err;
    }
  }

  if (vehicle) {
    await hireService.syncVehicleAvailability(vehicle._id).catch((err) => {
      logger.warn(`Could not sync availability for ${vehicle.registrationNumber}: ${err.message}`);
    });
  }

  logger.info(
    `Call order booking ${booking.bookingCode} created by admin ${admin.username} for customer ${customer._id} (${normalizedPhone})`
  );

  try {
    socket.emitBookingUpdate(booking, 'booking:created');
  } catch (err) {
    logger.warn(`Socket emit failed for ${booking.bookingCode}: ${err.message}`);
  }

  void adminNotificationService.recordBooking('bookingCreated', booking);

  return {
    booking,
    customer,
    isNewCustomer,
    isRepeatCustomer: previousBookingsCount > 0,
    totalCustomerBookings: previousBookingsCount + 1,
  };
}

/**
 * Lists call-order bookings with per-customer total booking count attached
 * so the table immediately highlights repeat customers.
 */
async function listCallBookings({ page = 1, limit = 20, bookingStatus, customerId, search }) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));

  const query = { source: CALL_ORDER_SOURCE };
  if (bookingStatus) query.bookingStatus = bookingStatus;
  if (customerId) query.customerId = customerId;

  if (search) {
    const escaped = String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(escaped, 'i');
    query.$or = [
      { bookingCode: pattern },
      { customerName: pattern },
      { customerPhone: pattern },
      { 'destination.address': pattern },
      { 'pickup.address': pattern },
      { 'vehicle.name': pattern },
      { 'vehicle.registrationNumber': pattern },
    ];
  }

  const [bookings, total] = await Promise.all([
    Booking.find(query)
      .sort({ createdAt: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit),
    Booking.countDocuments(query),
  ]);

  const customerIds = [...new Set(bookings.map((b) => b.customerId?.toString()).filter(Boolean))].map(
    (id) => new mongoose.Types.ObjectId(id)
  );

  const countsMap = new Map();
  if (customerIds.length) {
    const counts = await Booking.aggregate([
      { $match: { customerId: { $in: customerIds } } },
      { $group: { _id: '$customerId', total: { $sum: 1 } } },
    ]);
    for (const row of counts) {
      countsMap.set(row._id.toString(), row.total);
    }
  }

  const items = bookings.map((b) => ({
    ...b.toAdminListJSON(),
    customerId: b.customerId ? b.customerId.toString() : null,
    pickupTime: b.pickupTime || null,
    customerBookingCount: countsMap.get(b.customerId?.toString()) || 1,
  }));

  return { items, page: safePage, limit: safeLimit, total };
}

module.exports = {
  CALL_ORDER_SOURCE,
  parseCallOrderDates,
  resolveOrCreateCustomer,
  serializeHistoryBooking,
  getCustomerHistory,
  identifyByPhone,
  searchCustomers,
  listCustomersWithBookings,
  createCallBooking,
  listCallBookings,
};
