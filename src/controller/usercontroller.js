import bcrypt from 'bcryptjs';
import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, generateTempPassword } from '../utils/helper.js';

// PATCH /api/users/:id/active   body: { "isActive": true | false }
// Switch a login on or off. The account is never deleted.
export async function setUserActive(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid user id' });

    const isActive = req.body && req.body.isActive;
    if (typeof isActive !== 'boolean') {
      return res.status(400).json({ status: 'error', message: 'isActive must be true or false' });
    }
    if (id === req.user.id) {
      return res
        .status(400)
        .json({ status: 'error', message: 'You cannot change your own account status' });
    }

    const { rows } = await pool.query(
      `UPDATE user_account SET is_active = $2
        WHERE user_id = $1
    RETURNING user_id, username, role, is_active`,
      [id, isActive]
    );
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'User not found' });

    await writeAudit({
      action: isActive ? 'ACTIVATE_ACCOUNT' : 'DEACTIVATE_ACCOUNT',
      entityType: 'user_account',
      entityId: id,
      performedBy: req.user.id,
      newValue: { username: rows[0].username, isActive },
      ip: req.ip,
    });

    res.json({
      status: 'success',
      message: isActive ? 'Account activated' : 'Account deactivated',
      data: {
        userId: rows[0].user_id,
        username: rows[0].username,
        role: rows[0].role,
        isActive: rows[0].is_active,
      },
    });
  } catch (err) {
    next(err);
  }
}

// POST /api/users/:id/reset-password
// Makes a new temporary password, forces a change at next login, and removes any lock.
export async function resetUserPassword(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid user id' });

    if (id === req.user.id) {
      return res.status(400).json({
        status: 'error',
        message: 'To change your own password use /api/auth/change-password',
      });
    }

    const tempPassword = generateTempPassword();
    const hash = await bcrypt.hash(tempPassword, 12);

    const { rows } = await pool.query(
      `UPDATE user_account
          SET password_hash = $2, must_change_password = true,
              failed_login_attempts = 0, locked_until = NULL
        WHERE user_id = $1
    RETURNING user_id, username, role`,
      [id, hash]
    );
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'User not found' });

    await writeAudit({
      action: 'RESET_PASSWORD',
      entityType: 'user_account',
      entityId: id,
      performedBy: req.user.id,
      newValue: { username: rows[0].username },
      ip: req.ip,
    });

    res.json({
      status: 'success',
      message: 'Password reset. Give the temporary password to the user.',
      data: {
        userId: rows[0].user_id,
        username: rows[0].username,
        role: rows[0].role,
        tempPassword, // shown ONLY this one time
      },
    });
  } catch (err) {
    next(err);
  }
}