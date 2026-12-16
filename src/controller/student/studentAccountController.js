import bcrypt from 'bcryptjs';
import pool from '../../config/db.js';
import { writeAudit } from '../../audit/audit.js';
import { safeRollback } from '../../utils/dbTransaction.js';
import {
  parseId,
  isValidUsername,
  isValidEmail,
  isStrongPassword,
  deriveUsernameFromEmail,
  resolveUniqueUsername,
  generateTempPassword,
} from '../../utils/helper.js';

// ---------- POST /api/students/:id/account ----------
export async function createStudentAccount(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid student id' });

  const { email, password, username } = req.body || {};
  if (!isValidEmail(email)) return res.status(400).json({ status: 'error', message: 'A valid email address is required' });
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
    const s = await client.query('SELECT student_id, admission_no, status FROM student WHERE student_id = $1 FOR UPDATE', [id]);
    if (!s.rows[0]) {
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Student not found' });
    }
    if (s.rows[0].status !== 'Active') {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: `Only an Active student can get a login account. This student is ${s.rows[0].status}` });
    }
    const has = await client.query('SELECT 1 FROM user_account WHERE student_id = $1', [id]);
    if (has.rows[0]) {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: 'This student already has a login account' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const plainPassword = !password ? generateTempPassword() : password;
    const hash = await bcrypt.hash(plainPassword, 12);
    const baseUsername = s.rows[0].admission_no
      ? s.rows[0].admission_no.toLowerCase()
      : deriveUsernameFromEmail(cleanEmail, `student${id}`);
    const finalUsername = username ? username.trim() : await resolveUniqueUsername(client, baseUsername);

    const acc = await client.query(
      `INSERT INTO user_account (username, email, password_hash, role, student_id, must_change_password, created_by)
       VALUES ($1, $2, $3, 'student', $4, true, $5) RETURNING user_id, username, email, role, must_change_password`,
      [finalUsername, cleanEmail, hash, id, req.user.id]
    );
    await client.query('COMMIT');
    await writeAudit({
      action: 'CREATE_ACCOUNT', entityType: 'user_account', entityId: acc.rows[0].user_id, performedBy: req.user.id,
      newValue: { username: acc.rows[0].username, email: acc.rows[0].email, role: 'student', studentId: id }, ip: req.ip,
    });

    res.status(201).json({
      status: 'success',
      message: 'Login account created. Share the credentials with the student.',
      data: {
        account: {
          userId: acc.rows[0].user_id, username: acc.rows[0].username, email: acc.rows[0].email,
          role: acc.rows[0].role, mustChangePassword: acc.rows[0].must_change_password, tempPassword: plainPassword,
        },
      },
    });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}
