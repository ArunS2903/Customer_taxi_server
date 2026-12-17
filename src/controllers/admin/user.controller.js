'use strict';

const Admin = require('../../models/Admin');
const AdminInvite = require('../../models/AdminInvite');
const ApiError = require('../../utils/ApiError');
const asyncHandler = require('../../utils/asyncHandler');
const logger = require('../../config/logger');
const { env } = require('../../config/env');
const { ok, created } = require('../../utils/ApiResponse');
const emailProvider = require('../../services/email.provider');
const emailTemplate = require('../../services/emailTemplate.service');
const activityLog = require('../../services/activityLog.service');
const {
  ADMIN_ROLE,
  ADMIN_STATUS,
  AUDIT_ACTION,
} = require('../../constants/admin');

/**
 * Admin Users: the people who may use the panel, and the addresses that have
 * been approved to become one.
 *
 * The two halves are deliberately separate collections. An *invitation* is
 * permission for an address to reach the sign-up form; an *admin* is an
 * account that exists. Conflating them would mean writing a half-formed Admin
 * row with no password the moment somebody was invited, which would occupy the
 * username namespace and give `canSignIn` something awkward to be false about.
 *
 * Everything here is super-admin only, enforced by the router. The checks in
 * this file are about what a super admin may do to *themselves* and to the
 * last remaining super admin, which the role middleware cannot know.
 */

/** Nobody may lock the panel by removing the last way back into it. */
async function assertNotLastSuperAdmin(targetAdmin, what) {
  if (targetAdmin.role !== ADMIN_ROLE.SUPER_ADMIN) return;

  const others = await Admin.countDocuments({
    _id: { $ne: targetAdmin._id },
    role: ADMIN_ROLE.SUPER_ADMIN,
    status: ADMIN_STATUS.ACTIVE,
    isEmailVerified: true,
  });

  if (others === 0) {
    throw ApiError.conflict(
      `This is the only active super admin. ${what} would leave nobody able to approve accounts or manage the panel. ` +
        'Promote another admin to super admin first.',
      'LAST_SUPER_ADMIN'
    );
  }
}

/** A super admin acting on their own account is almost always a mistake. */
function assertNotSelf(req, targetId, what) {
  if (req.admin._id.toString() === targetId.toString()) {
    throw ApiError.badRequest(
      `You cannot ${what} your own account.`,
      'CANNOT_ACT_ON_SELF'
    );
  }
}

// --- GET /admin/users -------------------------------------------------------

const listAdmins = asyncHandler(async (req, res) => {
  const { page, limit, status, role, search, sortBy, sortDir } = req.query;

  const query = {};
  if (status) query.status = status;
  if (role) query.role = role;
  if (search) {
    // Escaped: a search for "a.b" must not be read as a wildcard, and a stray
    // "(" from a paste must not throw a regex error at the driver.
    const safe = String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    query.$or = [
      { name: { $regex: safe, $options: 'i' } },
      { username: { $regex: safe, $options: 'i' } },
      { email: { $regex: safe, $options: 'i' } },
    ];
  }

  const [items, total, counts] = await Promise.all([
    Admin.find(query)
      .sort({ [sortBy]: sortDir === 'asc' ? 1 : -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    Admin.countDocuments(query),
    // The counts are of *all* admins, not the filtered page: they are the
    // summary strip above the table, and a strip that moved with the filter
    // would be reporting the filter back at the reader.
    Admin.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
  ]);

  const byStatus = Object.fromEntries(counts.map((row) => [row._id, row.count]));

  return ok(
    res,
    {
      items: items.map((admin) => admin.toPublicJSON()),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
      counts: {
        total: Object.values(byStatus).reduce((sum, n) => sum + n, 0),
        pending: byStatus[ADMIN_STATUS.PENDING] || 0,
        active: byStatus[ADMIN_STATUS.ACTIVE] || 0,
        blocked: byStatus[ADMIN_STATUS.BLOCKED] || 0,
      },
    },
    'OK'
  );
});

// --- PATCH /admin/users/:adminId/status -------------------------------------

/**
 * Approve a pending sign-up, block an account, or let a blocked one back in.
 *
 * Approving also stamps `approvedBy` and `approvedAt`, which is the answer to
 * "who let this person in" that the audit log alone cannot give once the
 * approving admin's own account is gone.
 *
 * Blocking bumps `tokenVersion`, so the access token the blocked admin is
 * holding stops verifying on its next request rather than at the end of its
 * fifteen minutes.
 */
const updateAdminStatus = asyncHandler(async (req, res) => {
  const { status } = req.body;
  const admin = await Admin.findById(req.params.adminId);
  if (!admin) throw ApiError.notFound('No such admin account.', 'ADMIN_NOT_FOUND');

  if (status === ADMIN_STATUS.BLOCKED) {
    assertNotSelf(req, admin._id, 'block');
    await assertNotLastSuperAdmin(admin, 'Blocking it');
  }

  if (admin.status === status) {
    throw ApiError.conflict(`That account is already ${status}.`, 'ADMIN_STATUS_UNCHANGED');
  }

  if (status === ADMIN_STATUS.ACTIVE && !admin.isEmailVerified) {
    throw ApiError.conflict(
      'That account has not verified its email address yet, so it cannot be activated. ' +
        'Ask them to finish sign-up first.',
      'ADMIN_EMAIL_UNVERIFIED'
    );
  }

  const previous = admin.status;
  admin.status = status;

  if (status === ADMIN_STATUS.ACTIVE) {
    admin.approvedBy = req.admin._id;
    admin.approvedAt = new Date();
    // A blocked account's lock counter is stale by the time it is unblocked.
    admin.failedLoginAttempts = 0;
    admin.lockUntil = null;
  }

  if (status === ADMIN_STATUS.BLOCKED) {
    admin.tokenVersion += 1;
    admin.refreshTokenHash = null;
  }

  await admin.save();

  void activityLog.recordAudit({
    action:
      status === ADMIN_STATUS.BLOCKED
        ? AUDIT_ACTION.ADMIN_BLOCKED
        : previous === ADMIN_STATUS.PENDING
          ? AUDIT_ACTION.ADMIN_APPROVED
          : AUDIT_ACTION.ADMIN_UNBLOCKED,
    admin: req.admin,
    req,
    targetType: 'admin',
    targetId: admin._id,
    targetLabel: admin.username,
    changes: { status: { from: previous, to: status } },
  });

  logger.info(
    `Admin ${admin.username}: status ${previous} -> ${status} by ${req.admin.username}`
  );

  // Best-effort: tell them their account was let in. A failed email must not
  // fail the approval, which has already been written.
  if (status === ADMIN_STATUS.ACTIVE && previous === ADMIN_STATUS.PENDING) {
    void notifyApproved(admin).catch((err) =>
      logger.warn(`Could not email approval notice to ${admin.email}: ${err.message}`)
    );
  }

  return ok(res, { admin: admin.toPublicJSON() }, `Account ${status}.`);
});

// --- PATCH /admin/users/:adminId/role ---------------------------------------

const updateAdminRole = asyncHandler(async (req, res) => {
  const { role } = req.body;
  const admin = await Admin.findById(req.params.adminId);
  if (!admin) throw ApiError.notFound('No such admin account.', 'ADMIN_NOT_FOUND');

  assertNotSelf(req, admin._id, 'change the role of');

  if (admin.role === role) {
    throw ApiError.conflict(`That account is already ${role}.`, 'ADMIN_ROLE_UNCHANGED');
  }

  if (role !== ADMIN_ROLE.SUPER_ADMIN) {
    await assertNotLastSuperAdmin(admin, 'Demoting it');
  }

  const previous = admin.role;
  admin.role = role;
  await admin.save();

  void activityLog.recordAudit({
    action: AUDIT_ACTION.ADMIN_ROLE_CHANGED,
    admin: req.admin,
    req,
    targetType: 'admin',
    targetId: admin._id,
    targetLabel: admin.username,
    changes: { role: { from: previous, to: role } },
  });

  return ok(res, { admin: admin.toPublicJSON() }, `Role changed to ${role}.`);
});

// --- PATCH /admin/users/:adminId/contact ------------------------------------

/**
 * Set or clear an admin's mobile number.
 *
 * Unlike status and role, this is allowed on one's own account: a contact
 * number is not a privilege, and the usual reason to reach for this page is to
 * add your own. Recorded in the audit trail all the same - a changed contact
 * number is how a colleague would be reached about a booking, so who changed
 * it is worth knowing.
 *
 * The number is not verified. Nothing is sent to it, and no login path uses
 * it; treating it as proven would be the mistake, so the panel calls it a
 * contact number rather than implying otherwise.
 */
const updateAdminContact = asyncHandler(async (req, res) => {
  const { phone } = req.body;

  const admin = await Admin.findById(req.params.adminId);
  if (!admin) throw ApiError.notFound('No such admin account.', 'ADMIN_NOT_FOUND');

  const previous = admin.phone || null;
  if (previous === phone) {
    throw ApiError.conflict(
      phone ? 'That is already the number on this account.' : 'That account has no number to clear.',
      'ADMIN_CONTACT_UNCHANGED'
    );
  }

  admin.phone = phone;
  await admin.save();

  void activityLog.recordAudit({
    action: AUDIT_ACTION.ADMIN_CONTACT_CHANGED,
    admin: req.admin,
    req,
    targetType: 'admin',
    targetId: admin._id,
    targetLabel: admin.username,
    changes: { phone: { from: previous || 'none', to: phone || 'none' } },
  });

  logger.info(`Admin ${admin.username}: mobile number changed by ${req.admin.username}`);

  return ok(
    res,
    { admin: admin.toPublicJSON() },
    phone ? `Mobile number saved for ${admin.username}.` : `Mobile number removed from ${admin.username}.`
  );
});

// --- DELETE /admin/users/:adminId -------------------------------------------

const deleteAdmin = asyncHandler(async (req, res) => {
  const admin = await Admin.findById(req.params.adminId);
  if (!admin) throw ApiError.notFound('No such admin account.', 'ADMIN_NOT_FOUND');

  assertNotSelf(req, admin._id, 'delete');
  await assertNotLastSuperAdmin(admin, 'Deleting it');

  await Admin.deleteOne({ _id: admin._id });

  /**
   * Re-open the invitation that was used for this address.
   *
   * Without this, deleting an account would permanently bar the address: the
   * invitation is spent, the env list probably never had it, so there would be
   * no way back in short of inviting again. Re-opening it makes delete mean
   * "undo the sign-up", which is what an operator deleting a mistaken account
   * actually wants.
   */
  await AdminInvite.updateOne(
    { email: admin.email, status: 'registered' },
    { $set: { status: 'pending', registeredAt: null, registeredAdminId: null } }
  );

  void activityLog.recordAudit({
    action: AUDIT_ACTION.ADMIN_DELETED,
    admin: req.admin,
    req,
    targetType: 'admin',
    targetId: admin._id,
    targetLabel: admin.username,
    changes: { email: admin.email, role: admin.role, status: admin.status },
  });

  logger.info(`Admin ${admin.username} deleted by ${req.admin.username}`);

  return ok(res, { deleted: true, id: admin._id.toString() }, 'Account deleted.');
});

// --- Invitations ------------------------------------------------------------

/** The email an invited colleague receives. Best-effort, never blocking. */
async function sendInviteEmail(invite, invitedBy) {
  const appName = env.brand.appName;
  const paragraphs = [
    `${invitedBy || 'An administrator'} has approved this address to create an ${appName} admin account.`,
    'Open the admin panel, enter this email address on the sign-in page, and choose "Create one". ' +
      'You will be asked for a name, a username and a password, and then for a code we email to this address.',
  ];
  if (invite.note) paragraphs.push(`Note from the administrator: ${invite.note}`);

  const text =
    `${paragraphs.join('\n\n')}\n\n` +
    `Address approved: ${invite.email}\n` +
    (invite.expiresAt ? `This approval expires on ${invite.expiresAt.toDateString()}.\n` : '');

  await emailProvider.sendEmail({
    to: invite.email,
    subject: `You have been invited to the ${appName} admin panel`,
    text,
    html: emailTemplate.noticeEmail({
      title: 'Your admin account has been approved',
      preheader: `Create your ${appName} admin account.`,
      paragraphs,
      callout: invite.expiresAt
        ? `Approved address: ${invite.email} - expires ${invite.expiresAt.toDateString()}`
        : `Approved address: ${invite.email}`,
      actionLabel: env.admin.webOrigin ? 'Open the admin panel' : null,
      actionUrl: env.admin.webOrigin || null,
    }),
  });
}

/** Tells a pending admin their account has been approved. */
async function notifyApproved(admin) {
  const appName = env.brand.appName;
  const paragraphs = [
    `${admin.name}, your ${appName} admin account has been approved.`,
    'You can now sign in with your username or email address and the password you chose.',
  ];

  await emailProvider.sendEmail({
    to: admin.email,
    subject: `Your ${appName} admin account is active`,
    text: paragraphs.join('\n\n'),
    html: emailTemplate.noticeEmail({
      title: 'Your admin account is active',
      preheader: `Sign in to the ${appName} admin panel.`,
      paragraphs,
      callout: `Username: ${admin.username}`,
      actionLabel: env.admin.webOrigin ? 'Sign in' : null,
      actionUrl: env.admin.webOrigin || null,
    }),
  });
}

// --- POST /admin/users/invites ----------------------------------------------

const createInvite = asyncHandler(async (req, res) => {
  const { email, name, role, note, expiresInDays } = req.body;

  const existingAdmin = await Admin.findOne({ email }).select('isEmailVerified username');
  if (existingAdmin && existingAdmin.isEmailVerified) {
    throw ApiError.conflict(
      `An admin account already exists for ${email} (${existingAdmin.username}).`,
      'ADMIN_EXISTS',
      { field: 'email' }
    );
  }

  const expiresAt = expiresInDays
    ? new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000)
    : null;

  const invitedByName = req.admin.name || req.admin.username;

  /**
   * Upsert rather than insert.
   *
   * Re-inviting an address is the common correction - the first invitation
   * lapsed, or was revoked by mistake, or had the wrong role on it - and it
   * should reinstate that invitation rather than fail on the unique index and
   * leave the operator with a revoked row they cannot do anything with.
   */
  const invite = await AdminInvite.findOneAndUpdate(
    { email },
    {
      $set: {
        email,
        name: name || null,
        role,
        note: note || null,
        status: 'pending',
        expiresAt,
        invitedByAdminId: req.admin._id,
        invitedByName,
        revokedAt: null,
        revokedByAdminId: null,
        registeredAt: null,
        registeredAdminId: null,
      },
    },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );

  let emailSent = false;
  let emailError = null;
  try {
    await sendInviteEmail(invite, invitedByName);
    emailSent = true;
  } catch (err) {
    // The invitation is valid whether or not the email landed - the operator
    // can always tell the person in person. Reported so the panel can say so.
    emailError = err.message;
    logger.warn(`Admin invitation email to ${email} failed: ${err.message}`);
  }

  void activityLog.recordAudit({
    action: AUDIT_ACTION.ADMIN_APPROVED,
    admin: req.admin,
    req,
    targetType: 'admin_invite',
    targetId: invite._id,
    targetLabel: invite.email,
    changes: { invited: invite.email, role: invite.role },
  });

  logger.info(`Admin invitation for ${email} created by ${req.admin.username}`);

  return created(
    res,
    {
      invite: invite.toAdminJSON(),
      emailSent,
      emailError: emailSent ? null : emailError,
    },
    emailSent
      ? `${email} can now create an admin account. We have emailed them the details.`
      : `${email} can now create an admin account. We could not send the invitation email, so tell them directly.`
  );
});

// --- GET /admin/users/invites -----------------------------------------------

const listInvites = asyncHandler(async (req, res) => {
  const { page, limit, status, search } = req.query;

  const query = {};
  if (status) query.status = status;
  if (search) {
    const safe = String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    query.$or = [
      { email: { $regex: safe, $options: 'i' } },
      { name: { $regex: safe, $options: 'i' } },
    ];
  }

  const [items, total, pending] = await Promise.all([
    AdminInvite.find(query)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    AdminInvite.countDocuments(query),
    AdminInvite.countDocuments({ status: 'pending' }),
  ]);

  return ok(
    res,
    {
      items: items.map((invite) => invite.toAdminJSON()),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
      counts: { pending },
      /**
       * The addresses allowed by ADMIN_ALLOWED_EMAILS, shown read-only.
       *
       * Without this the page would be lying by omission: an operator looking
       * at an empty invitations list would conclude nobody can sign up, while
       * the environment variable quietly lets somebody in. They cannot be
       * revoked from here - they are a deployment setting - and the panel says
       * so.
       */
      environmentAllowList: env.admin.allowedEmails,
    },
    'OK'
  );
});

// --- DELETE /admin/users/invites/:inviteId ----------------------------------

const revokeInvite = asyncHandler(async (req, res) => {
  const invite = await AdminInvite.findById(req.params.inviteId);
  if (!invite) throw ApiError.notFound('No such invitation.', 'INVITE_NOT_FOUND');

  if (invite.status === 'registered') {
    throw ApiError.conflict(
      'That address has already created an account. Block or delete the account instead.',
      'INVITE_ALREADY_USED'
    );
  }

  if (invite.status === 'revoked') {
    throw ApiError.conflict('That invitation is already revoked.', 'INVITE_ALREADY_REVOKED');
  }

  invite.status = 'revoked';
  invite.revokedAt = new Date();
  invite.revokedByAdminId = req.admin._id;
  await invite.save();

  /**
   * An unverified sign-up started under this invitation is removed with it.
   *
   * Leaving it would mean a half-made account sitting on the email and the
   * username after the operator had explicitly withdrawn permission - and
   * since an unverified row can be re-driven by re-posting /signup, it would
   * also leave a way back in. A *verified* account is never touched here: that
   * is a real account, and deleting it is a separate, deliberate action.
   */
  const removed = await Admin.deleteOne({ email: invite.email, isEmailVerified: false });

  void activityLog.recordAudit({
    action: AUDIT_ACTION.ADMIN_BLOCKED,
    admin: req.admin,
    req,
    targetType: 'admin_invite',
    targetId: invite._id,
    targetLabel: invite.email,
    changes: { revoked: invite.email, removedPendingSignup: removed.deletedCount > 0 },
  });

  logger.info(`Admin invitation for ${invite.email} revoked by ${req.admin.username}`);

  return ok(
    res,
    { invite: invite.toAdminJSON(), removedPendingSignup: removed.deletedCount > 0 },
    `${invite.email} can no longer create an admin account.`
  );
});

module.exports = {
  listAdmins,
  updateAdminStatus,
  updateAdminRole,
  updateAdminContact,
  deleteAdmin,
  createInvite,
  listInvites,
  revokeInvite,
};
