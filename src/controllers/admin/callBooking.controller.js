'use strict';

const asyncHandler = require('../../utils/asyncHandler');
const { ok, created, paginated } = require('../../utils/ApiResponse');
const activityLog = require('../../services/activityLog.service');
const callBookingService = require('../../services/callBooking.service');
const { AUDIT_ACTION } = require('../../constants/admin');

const listCallBookings = asyncHandler(async (req, res) => {
  const result = await callBookingService.listCallBookings(req.query);
  return paginated(res, result.items, {
    page: result.page,
    limit: result.limit,
    total: result.total,
  });
});

const createCallBooking = asyncHandler(async (req, res) => {
  const result = await callBookingService.createCallBooking({
    admin: req.admin,
    payload: req.body,
  });

  void activityLog.recordAudit({
    action: AUDIT_ACTION.CALL_BOOKING_CREATED,
    admin: req.admin,
    req,
    targetType: 'booking',
    targetId: result.booking._id,
    targetLabel: result.booking.bookingCode,
    changes: {
      customerId: result.customer._id.toString(),
      customerPhone: result.customer.phone,
      isNewCustomer: result.isNewCustomer,
      totalCustomerBookings: result.totalCustomerBookings,
      destination: result.booking.destination?.address,
    },
  });

  return created(
    res,
    {
      booking: result.booking.toAdminJSON(),
      customer: {
        id: result.customer._id.toString(),
        fullName: result.customer.fullName,
        phone: result.customer.phone || null,
        email: result.customer.email || null,
        status: result.customer.status,
      },
      isNewCustomer: result.isNewCustomer,
      isRepeatCustomer: result.isRepeatCustomer,
      totalCustomerBookings: result.totalCustomerBookings,
    },
    result.isRepeatCustomer
      ? `Call order booking ${result.booking.bookingCode} created under existing customer (${result.totalCustomerBookings} total bookings).`
      : `Call order booking ${result.booking.bookingCode} created.`
  );
});

const identifyCustomer = asyncHandler(async (req, res) => {
  const result = await callBookingService.identifyByPhone(req.query.phone);
  return ok(res, result, 'OK');
});

const searchCustomers = asyncHandler(async (req, res) => {
  const items = await callBookingService.searchCustomers(req.query);
  return ok(res, { items }, 'OK');
});

const listCustomers = asyncHandler(async (req, res) => {
  const result = await callBookingService.listCustomersWithBookings(req.query);
  return paginated(res, result.items, {
    page: result.page,
    limit: result.limit,
    total: result.total,
  });
});

const getCustomerHistory = asyncHandler(async (req, res) => {
  const result = await callBookingService.getCustomerHistory(req.params.customerId);
  return ok(res, result, 'OK');
});

module.exports = {
  listCallBookings,
  createCallBooking,
  identifyCustomer,
  searchCustomers,
  listCustomers,
  getCustomerHistory,
};
