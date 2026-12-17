import pool from '../../config/db.js';
import { writeAudit } from '../../audit/audit.js';
import { safeRollback } from '../../utils/dbTransaction.js';
import {
  parseId,
  isValidUsername,
  isValidEmail,
  isStrongPassword,
} from '../../utils/helper.js';
import {
  STAFF_STATUSES,
  STAFF_FIELDS,
  formatStaff,
  insertTeacherAccount,
} from './staffHelpers.js';

// ---------- PATCH /api/staff/:id/status ----------
export async function setStaffStatus(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid staff id' });

  const newStatus = req.body && req.body.status;
  if (!STAFF_STATUSES.includes(newStatus)) {
    return res.status(400).json({ status: 'error', message: `status must be one of: ${STAFF_STATUSES.join(', ')}` });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const old = await client.query('SELECT status FROM staff WHERE staff_id = $1 FOR UPDATE', [id]);
    if (!old.rows[0]) {
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Staff member not found' });
    }

    const upd = await client.query(
      `UPDATE staff SET status = $2 WHERE staff_id = $1 RETURNING ${STAFF_FIELDS}`,
      [id, newStatus]
    );

    let accountDeactivated = false;
    if (newStatus !== 'Active') {
      const acc = await client.query(
        `UPDATE user_account SET is_active = false
          WHERE staff_id = $1 AND is_active = true AND user_id <> $2`,
        [id, req.user.id]
      );
      accountDeactivated = acc.rowCount > 0;
    }
    await client.query('COMMIT');

    await writeAudit({
      action: 'STAFF_STATUS_CHANGE', entityType: 'staff', entityId: id, performedBy: req.user.id,
      oldValue: { status: old.rows[0].status }, newValue: { status: newStatus, accountDeactivated }, ip: req.ip,
    });

    res.json({
      status: 'success',
      message: accountDeactivated
        ? 'Status changed and the login account was deactivated'
        : 'Status changed',
      data: formatStaff(upd.rows[0]),
    });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- POST /api/staff/:id/account ----------
export async function createStaffAccount(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid staff id' });

  const { email, password, username } = req.body || {};
  if (!isValidEmail(email)) {
    return res.status(400).json({ status: 'error', message: 'A valid email address is required' });
  }
  if (password !== undefined && password !== null && password !== '' && !isStrongPassword(password)) {
    return res.status(400).json({
      status: 'error',
      message: 'Password must be 8 to 128 characters and include uppercase, lowercase, and a number',
    });
  }
  if (username !== undefined && username !== null && !isValidUsername(username)) {
    return res.status(400).json({
      status: 'error',
      message: 'username must be 3 to 50 characters: letters, numbers, dot, dash or underscore',
    });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const s = await client.query('SELECT staff_id, full_name, status FROM staff WHERE staff_id = $1 FOR UPDATE', [id]);
    if (!s.rows[0]) {
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Staff member not found' });
    }
    if (s.rows[0].status !== 'Active') {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: 'Only an Active staff member can get a login account' });
    }

    const account = await insertTeacherAccount(
      client,
      id,
      { email, password: password || null, username: username || null, fullName: s.rows[0].full_name },
      req.user.id
    );
    await client.query('COMMIT');

    await writeAudit({
      action: 'CREATE_ACCOUNT', entityType: 'user_account', entityId: account.userId, performedBy: req.user.id,
      newValue: { username: account.username, email: account.email, role: account.role, staffId: id }, ip: req.ip,
    });

    res.status(201).json({
      status: 'success',
      message: account.tempPassword
        ? 'Login account created. Give the temporary password to the teacher.'
        : 'Login account created.',
      data: { account },
    });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}
