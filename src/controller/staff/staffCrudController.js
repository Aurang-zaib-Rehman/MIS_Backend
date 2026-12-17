import pool from '../../config/db.js';
import { writeAudit } from '../../audit/audit.js';
import { safeRollback } from '../../utils/dbTransaction.js';
import {
  parseId,
  isValidUsername,
  isValidEmail,
  isStrongPassword,
  getPagination,
} from '../../utils/helper.js';
import {
  STAFF_STATUSES,
  STAFF_FIELDS,
  formatStaff,
  validateStaff,
  insertTeacherAccount,
} from './staffHelpers.js';

// ---------- POST /api/staff ----------
export async function createStaff(req, res, next) {
  const body = req.body || {};
  const { errors, v } = validateStaff(body, false);

  const createAccount = body.createAccount === undefined ? true : body.createAccount;
  if (typeof createAccount !== 'boolean') errors.push('createAccount must be true or false');
  if (createAccount) {
    if (!isValidEmail(body.email)) {
      errors.push('A valid email is required when creating a login account');
    }
    if (body.password !== undefined && body.password !== null && body.password !== '') {
      if (!isStrongPassword(body.password)) {
        errors.push('password must be 8 to 128 characters and include uppercase, lowercase, and a number');
      }
    }
  }
  if (body.username !== undefined && body.username !== null && !isValidUsername(body.username)) {
    errors.push('username must be 3 to 50 characters: letters, numbers, dot, dash or underscore');
  }
  if (errors.length) {
    return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO staff
         (full_name, cnic, contact_number, designation, basic_salary, hire_date, qualification, address)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING ${STAFF_FIELDS}`,
      [
        v.full_name, v.cnic, v.contact_number, v.designation,
        v.basic_salary ?? 0, v.hire_date, v.qualification ?? null, v.address ?? null,
      ]
    );
    const staff = rows[0];

    let account = null;
    if (createAccount) {
      account = await insertTeacherAccount(
        client,
        staff.staff_id,
        { email: body.email, password: body.password || null, username: body.username || null, fullName: staff.full_name },
        req.user.id
      );
    }
    await client.query('COMMIT');

    await writeAudit({
      action: 'CREATE_STAFF', entityType: 'staff', entityId: staff.staff_id, performedBy: req.user.id,
      newValue: { fullName: staff.full_name, designation: staff.designation, accountCreated: !!account }, ip: req.ip,
    });
    if (account) {
      await writeAudit({
        action: 'CREATE_ACCOUNT', entityType: 'user_account', entityId: account.userId, performedBy: req.user.id,
        newValue: { username: account.username, email: account.email, role: account.role, staffId: staff.staff_id }, ip: req.ip,
      });
    }

    res.status(201).json({
      status: 'success',
      message: account
        ? account.tempPassword
          ? 'Staff member and login account created. Give the temporary password to the teacher.'
          : 'Staff member and login account created.'
        : 'Staff member created (no login account).',
      data: { staff: formatStaff(staff), account },
    });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- GET /api/staff?q=&status=&designation=&page=&limit= ----------
export async function listStaff(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const q = typeof req.query.q === 'string' && req.query.q.trim() ? req.query.q.trim() : null;
    const search = q ? `%${q.replace(/[\\%_]/g, '\\$&')}%` : null;

    let status = null;
    if (req.query.status !== undefined) {
      if (!STAFF_STATUSES.includes(req.query.status)) {
        return res.status(400).json({ status: 'error', message: `status must be one of: ${STAFF_STATUSES.join(', ')}` });
      }
      status = req.query.status;
    }

    const designation =
      typeof req.query.designation === 'string' && req.query.designation.trim()
        ? `%${req.query.designation.trim().replace(/[\\%_]/g, '\\$&')}%`
        : null;

    const where = `
      WHERE ($1::text IS NULL OR s.full_name ILIKE $1 OR s.cnic ILIKE $1 OR s.contact_number ILIKE $1)
        AND ($2::text IS NULL OR s.status = $2)
        AND ($3::text IS NULL OR s.designation ILIKE $3)`;

    const total = await pool.query(`SELECT COUNT(*)::int AS n FROM staff s ${where}`, [search, status, designation]);
    const { rows } = await pool.query(
      `SELECT s.staff_id, s.full_name, s.cnic, s.contact_number, s.designation,
              s.basic_salary, s.hire_date, s.qualification, s.address, s.status,
              u.user_id, u.username, u.email, u.is_active AS account_active,
              u.must_change_password, u.last_login_at
         FROM staff s
         LEFT JOIN user_account u ON u.staff_id = s.staff_id
         ${where}
        ORDER BY s.full_name, s.staff_id
        LIMIT $4 OFFSET $5`,
      [search, status, designation, limit, offset]
    );

    res.json({
      status: 'success',
      data: rows.map(formatStaff),
      pagination: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/staff/:id ----------
export async function getStaff(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid staff id' });

    const { rows } = await pool.query(
      `SELECT s.staff_id, s.full_name, s.cnic, s.contact_number, s.designation,
              s.basic_salary, s.hire_date, s.qualification, s.address, s.status,
              u.user_id, u.username, u.email, u.is_active AS account_active,
              u.must_change_password, u.last_login_at
         FROM staff s
         LEFT JOIN user_account u ON u.staff_id = s.staff_id
        WHERE s.staff_id = $1`,
      [id]
    );
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Staff member not found' });
    res.json({ status: 'success', data: formatStaff(rows[0]) });
  } catch (err) {
    next(err);
  }
}

// ---------- PUT /api/staff/:id ----------
export async function updateStaff(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid staff id' });

  const { errors, v } = validateStaff(req.body || {}, true);
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
  const columns = Object.keys(v);
  if (columns.length === 0) return res.status(400).json({ status: 'error', message: 'No fields to update' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const old = await client.query(`SELECT ${STAFF_FIELDS} FROM staff WHERE staff_id = $1 FOR UPDATE`, [id]);
    if (!old.rows[0]) {
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Staff member not found' });
    }

    const setSql = columns.map((c, i) => `${c} = $${i + 2}`).join(', ');
    const upd = await client.query(
      `UPDATE staff SET ${setSql} WHERE staff_id = $1 RETURNING ${STAFF_FIELDS}`,
      [id, ...columns.map((c) => v[c])]
    );
    await client.query('COMMIT');

    const before = {};
    const after = {};
    for (const c of columns) {
      if (String(old.rows[0][c]) !== String(upd.rows[0][c])) {
        before[c] = old.rows[0][c];
        after[c] = upd.rows[0][c];
      }
    }
    await writeAudit({
      action: 'UPDATE_STAFF', entityType: 'staff', entityId: id,
      performedBy: req.user.id, oldValue: before, newValue: after, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Staff member updated', data: formatStaff(upd.rows[0]) });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}
