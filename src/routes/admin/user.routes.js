'use strict';

const express = require('express');
const controller = require('../../controllers/admin/user.controller');
const activityController = require('../../controllers/admin/activity.controller');
const { validate } = require('../../middleware/validate');
const { requireAdmin, requireSuperAdmin } = require('../../middleware/adminAuth');
const schemas = require('../../validators/admin');

/**
 * Admin Users. Every route here is super-admin only.
 *
 * The guard is applied once, to the whole router, rather than per route: a
 * route added later inherits it, which is the failure mode worth designing
 * for. The ordering below matters as well - `/stats`, `/audit` and `/invites`
 * are declared before `/:adminId`, or Express would read "audit" as an admin
 * id and the param validator would reject it with a confusing message about
 * object ids.
 */
const router = express.Router();

router.use(requireAdmin, requireSuperAdmin);

// --- Audit trail and summary -------------------------------------------------

/**
 * GET /admin/users/stats - the counts above the Accounts table.
 *
 * Separate from the list's own `counts` because the strip answers questions
 * the list cannot: how many admins have never signed in, how many are locked
 * out by failed attempts, and how the roles are split. Those are properties of
 * the whole collection, not of a filtered page.
 */
router.get('/stats', activityController.adminUserStats);

/**
 * GET /admin/users/audit - who did what in the panel.
 *
 * Declared here, on the super-admin router, rather than beside the customer
 * activity log: an ordinary admin works with customer data, but a record of
 * their colleagues' actions is a different kind of access.
 */
router.get(
  '/audit',
  validate(schemas.listAuditQuerySchema, 'query'),
  activityController.listAudit
);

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

/**
 * PATCH /admin/users/:adminId/contact - set or clear the mobile number.
 *
 * Allowed on one's own account, unlike status and role: a contact number is
 * not a privilege, so there is no `assertNotSelf` behind this one.
 */
router.patch(
  '/:adminId/contact',
  validate(schemas.adminIdParamSchema, 'params'),
  validate(schemas.updateAdminContactSchema),
  controller.updateAdminContact
);

/** DELETE /admin/users/:adminId - remove an account entirely. */
router.delete(
  '/:adminId',
  validate(schemas.adminIdParamSchema, 'params'),
  controller.deleteAdmin
);

module.exports = router;
