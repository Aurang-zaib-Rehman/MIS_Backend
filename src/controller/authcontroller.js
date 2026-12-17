import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { withTransaction } from '../utils/dbTransaction.js';
import { isValidEmail } from '../utils/helper.js';

const MAX_FAILED_ATTEMPTS = 5; // wrong passwords before lock
const LOCK_MINUTES = 15; // how long the lock lasts

// Used when the email does not exist, so the reply takes the same time as a real user
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);

const INVALID_LOGIN = { status: 'error', message: 'Invalid email or password' };

async function getUserProfile(userId) {
  const { rows } = await pool.query(
    `SELECT u.user_id, u.username, u.email, u.role, u.staff_id, u.student_id,
            u.must_change_password, u.last_login_at,
            COALESCE(s.full_name, st.full_name) AS full_name,
            COALESCE(u.profile_picture, s.profile_picture, st.profile_picture) AS profile_picture
       FROM user_account u
       LEFT JOIN staff   s  ON s.staff_id    = u.staff_id
       LEFT JOIN student st ON st.student_id = u.student_id
      WHERE u.user_id = $1`,
    [userId]
  );
  const u = rows[0];
  if (!u) return null;
  return {
    id: u.user_id,
    username: u.username,
    email: u.email,
    role: u.role,
    fullName: u.full_name,
    profilePicture: u.profile_picture || null,
    staffId: u.staff_id,
    studentId: u.student_id,
    mustChangePassword: u.must_change_password,
    lastLoginAt: u.last_login_at,
  };
}

// POST /api/auth/login
export async function login(req, res, next) {
  try {
    const { email, password } = req.body || {};

    if (
      typeof email !== 'string' ||
      typeof password !== 'string' ||
      !email.trim() ||
      !password
    ) {
      return res
        .status(400)
        .json({ status: 'error', message: 'Email and password are required' });
    }
    if (email.trim().length > 150 || password.length > 128) {
      return res.status(400).json({ status: 'error', message: 'Email or password too long' });
    }

    const cleanEmail = email.trim().toLowerCase();
    if (!isValidEmail(cleanEmail)) {
      return res.status(400).json({ status: 'error', message: 'Please enter a valid email address' });
    }

    const { rows } = await pool.query(
      `SELECT user_id, username, email, password_hash, role, is_active, locked_until
         FROM user_account
        WHERE lower(email) = lower($1)`,
      [cleanEmail]
    );
    const user = rows[0];

    // 1) Unknown email
    if (!user) {
      await bcrypt.compare(password, DUMMY_HASH);
      await writeAudit({
        action: 'LOGIN_FAILED',
        entityType: 'user_account',
        newValue: { email: cleanEmail, reason: 'unknown email' },
        ip: req.ip,
      });
      return res.status(401).json(INVALID_LOGIN);
    }

    // 2) Account is locked
    if (user.locked_until && new Date(user.locked_until) > new Date()) {
      const minutes = Math.ceil((new Date(user.locked_until) - new Date()) / 60000);
      await writeAudit({
        action: 'LOGIN_BLOCKED',
        entityType: 'user_account',
        entityId: user.user_id,
        performedBy: user.user_id,
        newValue: { email: cleanEmail, reason: 'account locked' },
        ip: req.ip,
      });
      return res.status(423).json({
        status: 'error',
        message: `Account is temporarily locked. Try again in ${minutes} minute(s).`,
      });
    }

    // 3) Wrong password
    const passwordOk = await bcrypt.compare(password, user.password_hash);
    if (!passwordOk) {
      const upd = await pool.query(
        `UPDATE user_account
            SET failed_login_attempts = CASE WHEN failed_login_attempts + 1 >= $2
                                             THEN 0 ELSE failed_login_attempts + 1 END,
                locked_until = CASE WHEN failed_login_attempts + 1 >= $2
                                    THEN now() + make_interval(mins => $3)
                                    ELSE locked_until END
          WHERE user_id = $1
        RETURNING locked_until`,
        [user.user_id, MAX_FAILED_ATTEMPTS, LOCK_MINUTES]
      );
      const nowLocked =
        upd.rows[0].locked_until && new Date(upd.rows[0].locked_until) > new Date();

      await writeAudit({
        action: 'LOGIN_FAILED',
        entityType: 'user_account',
        entityId: user.user_id,
        performedBy: user.user_id,
        newValue: { email: cleanEmail, reason: 'wrong password', locked: nowLocked },
        ip: req.ip,
      });

      if (nowLocked) {
        return res.status(423).json({
          status: 'error',
          message: `Too many wrong passwords. Account locked for ${LOCK_MINUTES} minutes.`,
        });
      }
      return res.status(401).json(INVALID_LOGIN);
    }

    // 4) Password is right but account is switched off
    if (!user.is_active) {
      await writeAudit({
        action: 'LOGIN_DENIED',
        entityType: 'user_account',
        entityId: user.user_id,
        performedBy: user.user_id,
        newValue: { email: cleanEmail, reason: 'account deactivated' },
        ip: req.ip,
      });
      return res
        .status(403)
        .json({ status: 'error', message: 'Your account is deactivated. Contact the admin.' });
    }

    // 5) Success
    await pool.query(
      `UPDATE user_account
          SET failed_login_attempts = 0, locked_until = NULL, last_login_at = now()
        WHERE user_id = $1`,
      [user.user_id]
    );

    const token = jwt.sign({ sub: String(user.user_id), role: user.role }, process.env.JWT_SECRET, {
      expiresIn: process.env.JWT_EXPIRES_IN || '8h',
    });

    await writeAudit({
      action: 'LOGIN',
      entityType: 'user_account',
      entityId: user.user_id,
      performedBy: user.user_id,
      newValue: { email: user.email },
      ip: req.ip,
    });

    const profile = await getUserProfile(user.user_id);
    res.json({ status: 'success', message: 'Login successful', token, user: profile });
  } catch (err) {
    next(err);
  }
}

// GET /api/auth/me
export async function me(req, res, next) {
  try {
    const profile = await getUserProfile(req.user.id);
    res.json({ status: 'success', user: profile });
  } catch (err) {
    next(err);
  }
}

// POST /api/auth/change-password
export async function changePassword(req, res, next) {
  try {
    const { currentPassword, newPassword } = req.body || {};

    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
      return res
        .status(400)
        .json({ status: 'error', message: 'currentPassword and newPassword are required' });
    }
    if (newPassword.length > 128 || !/^(?=.*[A-Za-z])(?=.*\d).{8,}$/.test(newPassword)) {
      return res.status(400).json({
        status: 'error',
        message: 'New password must be at least 8 characters and contain a letter and a number',
      });
    }
    if (newPassword === currentPassword) {
      return res
        .status(400)
        .json({ status: 'error', message: 'New password must be different from the current one' });
    }

    const { rows } = await pool.query('SELECT password_hash FROM user_account WHERE user_id = $1', [
      req.user.id,
    ]);
    const ok = await bcrypt.compare(currentPassword, rows[0].password_hash);
    if (!ok) {
      return res.status(401).json({ status: 'error', message: 'Current password is wrong' });
    }

    const newHash = await bcrypt.hash(newPassword, 12);
    await pool.query(
      `UPDATE user_account
          SET password_hash = $2, must_change_password = false, password_changed_at = now()
        WHERE user_id = $1`,
      [req.user.id, newHash]
    );

    await writeAudit({
      action: 'CHANGE_PASSWORD',
      entityType: 'user_account',
      entityId: req.user.id,
      performedBy: req.user.id,
      ip: req.ip,
    });

    res.json({ status: 'success', message: 'Password changed successfully' });
  } catch (err) {
    next(err);
  }
}

const MAX_AVATAR_DATA_LENGTH = 180000;
const DATA_IMAGE_RE = /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const HTTPS_IMAGE_RE = /^https:\/\/[^\s"'<>]{1,500}$/;

// PATCH /api/auth/profile-picture
export async function updateProfilePicture(req, res, next) {
  try {
    const raw = req.body ? req.body.profilePicture : undefined;

    if (raw === undefined) {
      return res.status(400).json({ status: 'error', message: 'profilePicture field is required' });
    }

    let nextValue = null;
    if (raw !== null && raw !== '') {
      if (typeof raw !== 'string') {
        return res.status(400).json({ status: 'error', message: 'profilePicture must be an image string or null' });
      }
      const trimmed = raw.trim();
      if (trimmed.length > MAX_AVATAR_DATA_LENGTH) {
        return res.status(400).json({ status: 'error', message: 'Profile image is too large. Please upload a smaller image.' });
      }
      if (!DATA_IMAGE_RE.test(trimmed) && !HTTPS_IMAGE_RE.test(trimmed)) {
        return res.status(400).json({
          status: 'error',
          message: 'Profile image must be a valid JPG, PNG, or WebP image',
        });
      }
      nextValue = trimmed;
    }

    await withTransaction(async (client) => {
      await client.query(
        'UPDATE user_account SET profile_picture = $2 WHERE user_id = $1',
        [req.user.id, nextValue]
      );
      if (req.user.staffId) {
        await client.query(
          'UPDATE staff SET profile_picture = $2 WHERE staff_id = $1',
          [req.user.staffId, nextValue]
        );
      }
      if (req.user.studentId) {
        await client.query(
          'UPDATE student SET profile_picture = $2 WHERE student_id = $1',
          [req.user.studentId, nextValue]
        );
      }
    });

    await writeAudit({
      action: 'UPDATE_PROFILE_PICTURE',
      entityType: 'user_account',
      entityId: req.user.id,
      performedBy: req.user.id,
      newValue: { hasPicture: Boolean(nextValue) },
      ip: req.ip,
    });

    const user = await getUserProfile(req.user.id);
    res.json({
      status: 'success',
      message: nextValue ? 'Profile photo updated' : 'Profile photo removed',
      user,
    });
  } catch (err) {
    next(err);
  }
}