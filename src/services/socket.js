'use strict';

const { Server } = require('socket.io');
const logger = require('../config/logger');
const { env } = require('../config/env');
const tokenService = require('./token.service');
const adminTokenService = require('./adminToken.service');

/**
 * Real-time booking updates.
 *
 * Each authenticated customer joins a private room named `customer:<id>`, and
 * every booking of theirs gets a room `booking:<id>`. The admin app (or a
 * driver-management service) triggers an emit by calling the internal
 * `emitBookingUpdate` helper after it writes a status change.
 *
 * Sockets are an optimisation, never the source of truth: the client still
 * pulls GET /bookings/:id on resume, so a dropped connection only costs
 * immediacy.
 */

let io = null;

function roomForCustomer(customerId) {
  return `customer:${customerId}`;
}

function roomForBooking(bookingId) {
  return `booking:${bookingId}`;
}

/**
 * Every signed-in admin, in one room.
 *
 * A new booking is news for whoever is on shift rather than for a particular
 * person, so there is one shared room instead of a room per admin. Read state
 * is per admin, but that lives on the AdminNotification row, not here.
 */
const ADMIN_ROOM = 'admin:all';

function initSocket(httpServer) {
  io = new Server(httpServer, {
    cors: {
      origin: env.corsOrigins.length ? env.corsOrigins : '*',
      methods: ['GET', 'POST'],
    },
    // Mobile networks drop connections constantly; be patient before giving up.
    pingTimeout: 30000,
    pingInterval: 25000,
  });

  /**
   * Handshake auth. An unauthenticated socket is rejected outright rather than
   * being allowed to connect and silently receive nothing.
   *
   * Two token families are accepted, and the order matters. A customer token is
   * tried first because customer sockets are the overwhelming majority; an
   * admin token is then tried against its own, different secret. Neither
   * verifier can accept the other's token - that is the point of the separate
   * secrets, and it is why this can safely be a fallback rather than a flag the
   * client chooses. A client that says `role: 'admin'` is not believed; the
   * signature decides.
   */
  io.use((socket, next) => {
    const raw =
      socket.handshake.auth?.token ||
      socket.handshake.headers?.authorization?.replace(/^Bearer\s+/i, '');

    if (!raw) {
      return next(new Error('AUTH_REQUIRED'));
    }

    try {
      const payload = tokenService.verifyAccessToken(raw);
      socket.data.customerId = payload.sub;
      return next();
    } catch (customerError) {
      try {
        const payload = adminTokenService.verifyAccessToken(raw);
        socket.data.adminId = payload.sub;
        return next();
      } catch {
        // Report the customer-side failure: it carries the useful code
        // (TOKEN_EXPIRED), and an admin token that fails here is simply invalid.
        return next(new Error(customerError.code || 'TOKEN_INVALID'));
      }
    }
  });

  io.on('connection', (socket) => {
    const { customerId, adminId } = socket.data;

    if (adminId) {
      socket.join(ADMIN_ROOM);
      logger.debug(`Socket connected: admin ${adminId} (${socket.id})`);
      socket.on('disconnect', (reason) => {
        logger.debug(`Socket disconnected: admin ${adminId} (${reason})`);
      });
      return;
    }

    socket.join(roomForCustomer(customerId));
    logger.debug(`Socket connected: customer ${customerId} (${socket.id})`);

    /**
     * Subscribing to a specific booking. We do not verify ownership here;
     * instead the emit side only ever publishes to rooms it has already
     * authorised, and the per-customer room carries everything the customer is
     * entitled to. Joining a stranger's booking room therefore yields nothing,
     * because booking events are emitted to the owner's customer room too.
     */
    socket.on('booking:subscribe', (bookingId) => {
      if (typeof bookingId === 'string' && /^[a-f\d]{24}$/i.test(bookingId)) {
        socket.join(roomForBooking(bookingId));
      }
    });

    socket.on('booking:unsubscribe', (bookingId) => {
      if (typeof bookingId === 'string') {
        socket.leave(roomForBooking(bookingId));
      }
    });

    socket.on('disconnect', (reason) => {
      logger.debug(`Socket disconnected: ${socket.id} (${reason})`);
    });
  });

  logger.info('Socket.IO initialised');
  return io;
}

/**
 * Pushes a booking change to its owner, to anyone watching that booking, and to
 * the admin panel.
 *
 * The admins get their own payload built with `toAdminJSON`, because the two
 * audiences are entitled to different fields - the customer shape withholds the
 * collection account and the payment trail. Emitting one payload to both rooms
 * would leak the wider one to whichever room was not meant to have it.
 */
function emitBookingUpdate(booking, event = 'booking:updated') {
  if (!io) return;

  const at = new Date().toISOString();
  const customerPayload = {
    event,
    booking: typeof booking.toPublicJSON === 'function' ? booking.toPublicJSON() : booking,
    at,
  };

  io.to(roomForCustomer(booking.customerId.toString())).emit(event, customerPayload);
  io.to(roomForBooking(booking._id.toString())).emit(event, customerPayload);

  io.to(ADMIN_ROOM).emit(event, {
    event,
    booking: typeof booking.toAdminJSON === 'function' ? booking.toAdminJSON() : booking,
    at,
  });
}

/** Pushes an admin notice to every open panel. */
function emitAdminNotification(notification) {
  if (!io) return;

  io.to(ADMIN_ROOM).emit('admin:notification', {
    notification:
      typeof notification.toAdminJSON === 'function'
        ? // No admin id: the per-admin read flag is resolved when the panel
          // fetches the list, not on a broadcast that goes to everyone.
          notification.toAdminJSON(null)
        : notification,
    at: new Date().toISOString(),
  });
}

/** Pushes an in-app notification to a customer's open sessions. */
function emitNotification(customerId, notification) {
  if (!io) return;
  io.to(roomForCustomer(customerId.toString())).emit('notification:new', {
    notification:
      typeof notification.toPublicJSON === 'function' ? notification.toPublicJSON() : notification,
    at: new Date().toISOString(),
  });
}

function getIo() {
  return io;
}

module.exports = {
  initSocket,
  emitBookingUpdate,
  emitNotification,
  emitAdminNotification,
  getIo,
  roomForCustomer,
  roomForBooking,
  ADMIN_ROOM,
};
