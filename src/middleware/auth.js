import jwt from 'jsonwebtoken';
import pool from '../config/db.js';

// Routes a user is still allowed to use while "must change password" is on
const ALLOWED_BEFORE_PASSWORD_CHANGE = ['/api/auth/change-password', '/api/auth/me'];

// 1) Checks the token. Puts the logged-in user in req.user.
export async function authenticate(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const [scheme, token] = header.split(' ');

    if (scheme !== 'Bearer' || !token) {
      return res.status(401).json({ status: 'error', message: 'Login required' });
    }

    let payload;
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET);
    } catch {
      return res.status(401).json({ status: 'error', message: 'Invalid or expired token' });
    }

    // Look in the database every time, so a deactivated account stops working at once
    const { rows } = await pool.query(
      `SELECT user_id, username, email, role, staff_id, student_id, is_active, must_change_password
         FROM user_account
        WHERE user_id = $1`,
      [payload.sub]
    );
    const user = rows[0];

    if (!user || !user.is_active) {
      return res.status(401).json({ status: 'error', message: 'Account is not active' });
    }

    const path = req.originalUrl.split('?')[0];
    if (user.must_change_password && !ALLOWED_BEFORE_PASSWORD_CHANGE.includes(path)) {
      return res
        .status(403)
        .json({ status: 'error', message: 'You must change your password first' });
    }

    req.user = {
      id: user.user_id,
      username: user.username,
      email: user.email,
      role: user.role,
      staffId: user.staff_id,
      studentId: user.student_id,
      mustChangePassword: user.must_change_password,
    };
    next();
  } catch (err) {
    next(err);
  }
}

// 2) Checks the role. Use after authenticate:  authorize('admin')  or  authorize('admin', 'teacher')
export function authorize(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ status: 'error', message: 'Login required' });
    }
    if (!allowedRoles.includes(req.user.role)) {
      return res
        .status(403)
        .json({ status: 'error', message: 'You do not have permission for this action' });
    }
    next();
  };
}