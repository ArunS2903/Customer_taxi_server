'use strict';

/**
 * Enums for the Admin Web Application, kept apart from constants/domain.js
 * because nothing here crosses the customer app's API boundary. The admin
 * frontend mirrors these strings in src/lib/constants.js.
 */

const ADMIN_ROLE = {
  SUPER_ADMIN: 'super_admin',
  ADMIN: 'admin',
};

const ADMIN_ROLE_VALUES = Object.values(ADMIN_ROLE);

const ADMIN_STATUS = {
  // Email proven, but a super_admin has not let them in yet.
  PENDING: 'pending',
  ACTIVE: 'active',
  BLOCKED: 'blocked',
};

const ADMIN_STATUS_VALUES = Object.values(ADMIN_STATUS);

const ADMIN_OTP_PURPOSE = {
  SIGNUP_VERIFY: 'signup_verify',
  PASSWORD_RESET: 'password_reset',
};

const ADMIN_OTP_PURPOSE_VALUES = Object.values(ADMIN_OTP_PURPOSE);

/**
 * Customer-side activity worth showing on the Activity Logs page. These are
 * written by the existing auth / booking / profile controllers.
 */
const ACTIVITY_ACTION = {
  REGISTER: 'register',
  LOGIN: 'login',
  LOGOUT: 'logout',
  BOOKING_CREATED: 'booking_created',
  BOOKING_CANCELLED: 'booking_cancelled',
  PROFILE_UPDATED: 'profile_updated',
  PASSWORD_CHANGED: 'password_changed',
};

const ACTIVITY_ACTION_VALUES = Object.values(ACTIVITY_ACTION);

/** Actions that count as "the customer used the app" for the active-users card. */
const ACTIVE_USE_ACTIONS = [
  ACTIVITY_ACTION.LOGIN,
  ACTIVITY_ACTION.BOOKING_CREATED,
  ACTIVITY_ACTION.BOOKING_CANCELLED,
  ACTIVITY_ACTION.PROFILE_UPDATED,
];

/** Admin-side actions, recorded in the separate AdminAuditLog collection. */
const AUDIT_ACTION = {
  ADMIN_LOGIN: 'admin_login',
  ADMIN_LOGOUT: 'admin_logout',
  ADMIN_SIGNUP: 'admin_signup',
  ADMIN_PASSWORD_RESET: 'admin_password_reset',
  ADMIN_APPROVED: 'admin_approved',
  ADMIN_BLOCKED: 'admin_blocked',
  ADMIN_UNBLOCKED: 'admin_unblocked',
  ADMIN_ROLE_CHANGED: 'admin_role_changed',
  ADMIN_CONTACT_CHANGED: 'admin_contact_changed',
  ADMIN_DELETED: 'admin_deleted',
  VEHICLE_CREATED: 'vehicle_created',
  VEHICLE_UPDATED: 'vehicle_updated',
  VEHICLE_DELETED: 'vehicle_deleted',
  VEHICLE_IMAGES_CHANGED: 'vehicle_images_changed',
  DRIVER_CREATED: 'driver_created',
  DRIVER_UPDATED: 'driver_updated',
  DRIVER_DELETED: 'driver_deleted',
  DRIVER_STATUS_CHANGED: 'driver_status_changed',
  BOOKING_STATUS_CHANGED: 'booking_status_changed',
  BOOKING_DRIVER_ALLOCATED: 'booking_driver_allocated',
  BOOKING_DRIVER_RELEASED: 'booking_driver_released',
  BOOKING_PAYMENT_VERIFIED: 'booking_payment_verified',
  BOOKING_PAYMENT_REJECTED: 'booking_payment_rejected',
  CALL_BOOKING_CREATED: 'call_booking_created',
  CUSTOMER_BLOCKED: 'customer_blocked',
  CUSTOMER_UNBLOCKED: 'customer_unblocked',
};

const AUDIT_ACTION_VALUES = Object.values(AUDIT_ACTION);

module.exports = {
  ADMIN_ROLE,
  ADMIN_ROLE_VALUES,
  ADMIN_STATUS,
  ADMIN_STATUS_VALUES,
  ADMIN_OTP_PURPOSE,
  ADMIN_OTP_PURPOSE_VALUES,
  ACTIVITY_ACTION,
  ACTIVITY_ACTION_VALUES,
  ACTIVE_USE_ACTIONS,
  AUDIT_ACTION,
  AUDIT_ACTION_VALUES,
};
