'use strict';

const express = require('express');
const controller = require('../../controllers/admin/user.controller');
const { validate } = require('../../middleware/validate');
const { requireAdmin, requireSuperAdmin } = require('../../middleware/adminAuth');
const schemas = require('../../validators/admin');

/**
 * Admin Users. Every route here is super-admin only.
 *
 * The guard is applied once, to the whole router, rather than per route: a
 * route added later inherits it, which is the failure mode worth designing
 * for. The ordering below matters as well - `/invites` is declared before
 * `/:adminId`, or Express would read "invites" as an admin id and the param
 * validator would reject it with a confusing message about object ids.
 */
const router = express.Router();

router.use(requireAdmin, requireSuperAdmin);

// --- Invitations ------------------------------------------------------------

/** GET /admin/users/invites - the addresses approved to create an account. */
router.get(
  '/invites',
  validate(schemas.listInvitesQuerySchema, 'query'),
  controller.listInvites
);

/**
 * POST /admin/users/invites
 * Body: { email, name?, role?, note?, expiresInDays? }
 *
 * Approves one address. That address - and no other - then sees the "Create
 * one" option on the sign-in page.
 */
router.post('/invites', validate(schemas.createInviteSchema), controller.createInvite);

/** DELETE /admin/users/invites/:inviteId - withdraw the approval. */
router.delete(
  '/invites/:inviteId',
  validate(schemas.inviteIdParamSchema, 'params'),
  controller.revokeInvite
);

// --- Accounts ---------------------------------------------------------------

/** GET /admin/users - the panel's people, with status and role filters. */
router.get('/', validate(schemas.listAdminsQuerySchema, 'query'), controller.listAdmins);

/** PATCH /admin/users/:adminId/status - approve, block or unblock. */
router.patch(
  '/:adminId/status',
  validate(schemas.adminIdParamSchema, 'params'),
  validate(schemas.updateAdminStatusSchema),
  controller.updateAdminStatus
);

/** PATCH /admin/users/:adminId/role - admin <-> super_admin. */
router.patch(
  '/:adminId/role',
  validate(schemas.adminIdParamSchema, 'params'),
  validate(schemas.updateAdminRoleSchema),
  controller.updateAdminRole
);

/** DELETE /admin/users/:adminId - remove an account entirely. */
router.delete(
  '/:adminId',
  validate(schemas.adminIdParamSchema, 'params'),
  controller.deleteAdmin
);

module.exports = router;
