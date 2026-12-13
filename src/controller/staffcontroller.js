import bcrypt from 'bcryptjs';
import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import {
  parseId,
  normalizeCnic,
  isValidPhone,
  isValidDate,
  isValidUsername,
  isValidEmail,
  deriveUsernameFromEmail,
  resolveUniqueUsername,
  generateTempPassword,
  getPagination,
} from '../utils/helper.js';

const STAFF_STATUSES = ['Active', 'Inactive', 'Resigned', 'Terminated'];

const STAFF_FIELDS = `staff_id, full_name, cnic, contact_number, designation,
                      basic_salary, hire_date, qualification, address, status`;

// ---------- helpers ----------

function formatStaff(r) {
  const out = {
    id: r.staff_id,
    fullName: r.full_name,
    cnic: r.cnic,
    contactNumber: r.contact_number,
    designation: r.designation,
    basicSalary: Number(r.basic_salary),
    hireDate: r.hire_date,
    qualification: r.qualification,
    address: r.address,
    status: r.status,
  };
  if ('user_id' in r) {
    out.account = r.user_id
      ? {
          userId: r.user_id,
          username: r.username,
          email: r.email,
          isActive: r.account_active,
          mustChangePassword: r.must_change_password,
          lastLoginAt: r.last_login_at,
        }
      : null;
  }
  return out;
}

// Checks the body. partial = true for updates (only the sent fields are checked).
function validateStaff(body, partial) {
  const errors = [];
  const v = {};
  const has = (k) => body[k] !== undefined;

  if (!partial) {
    for (const k of ['fullName', 'cnic', 'contactNumber', 'designation', 'hireDate']) {
      if (!has(k)) errors.push(`${k} is required`);
    }
  }

  if (has('fullName')) {
    const s = typeof body.fullName === 'string' ? body.fullName.trim() : '';
    if (s.length < 2 || s.length > 150) errors.push('fullName must be 2 to 150 characters');
    else v.full_name = s;
  }

  if (has('cnic')) {
    const c = normalizeCnic(body.cnic);
    if (!c) errors.push('cnic must be 13 digits, like 17301-1234567-1');
    else v.cnic = c;
  }

  if (has('contactNumber')) {
    if (!isValidPhone(body.contactNumber)) errors.push('contactNumber is not a valid phone number');
    else v.contact_number = body.contactNumber.trim();
  }

  if (has('designation')) {
    const s = typeof body.designation === 'string' ? body.designation.trim() : '';
    if (s.length < 1 || s.length > 100) errors.push('designation must be 1 to 100 characters');
    else v.designation = s;
  }

  if (has('basicSalary')) {
    const n = Number(body.basicSalary);
    if (body.basicSalary === null || body.basicSalary === '' || !Number.isFinite(n) || n < 0 || n > 99999999.99) {
      errors.push('basicSalary must be a number, 0 or more');
    } else {
      v.basic_salary = n;
    }
  }

  if (has('hireDate')) {
    if (!isValidDate(body.hireDate)) errors.push('hireDate must be a real date like 2026-01-31');
    else v.hire_date = body.hireDate;
  }

  for (const [key, col, max] of [
    ['qualification', 'qualification', 200],
    ['address', 'address', 500],
  ]) {
    if (has(key)) {
      if (body[key] === null || body[key] === '') {
        v[col] = null;
      } else if (typeof body[key] !== 'string' || body[key].trim().length > max) {
        errors.push(`${key} must be text up to ${max} characters`);
      } else {
        v[col] = body[key].trim();
      }
    }
  }

  return { errors, v };
}

// Makes a teacher login account inside an open transaction. Returns tempPassword if auto-generated.
async function insertTeacherAccount(client, staffId, { email, password, username }, createdBy) {
  const cleanEmail = email.trim().toLowerCase();
  const finalUsername = username
    ? username.trim()
    : await resolveUniqueUsername(client, deriveUsernameFromEmail(cleanEmail, `teacher${staffId}`));

  const generated = !password;
  const plainPassword = generated ? generateTempPassword() : password;
  const hash = await bcrypt.hash(plainPassword, 12);

  const { rows } = await client.query(
    `INSERT INTO user_account
       (username, email, password_hash, role, staff_id, must_change_password, created_by)
     VALUES ($1, $2, $3, 'teacher', $4, true, $5)
     RETURNING user_id, username, email, role, must_change_password`,
    [finalUsername, cleanEmail, hash, staffId, createdBy]
  );

  const account = {
    userId: rows[0].user_id,
    username: rows[0].username,
    email: rows[0].email,
    role: rows[0].role,
    mustChangePassword: rows[0].must_change_password,
  };
  if (generated) {
    account.tempPassword = plainPassword; // shown ONLY this one time
  }
  return account;
}

async function rollback(client) {
  try {
    await client.query('ROLLBACK');
  } catch {
    /* ignore */
  }
}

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
      if (typeof body.password !== 'string' || body.password.length < 8 || body.password.length > 128) {
        errors.push('password must be 8 to 128 characters');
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
        v.full_name,
        v.cnic,
        v.contact_number,
        v.designation,
        v.basic_salary ?? 0,
        v.hire_date,
        v.qualification ?? null,
        v.address ?? null,
      ]
    );
    const staff = rows[0];

    let account = null;
    if (createAccount) {
      account = await insertTeacherAccount(
        client,
        staff.staff_id,
        {
          email: body.email,
          password: body.password || null,
          username: body.username || null,
        },
        req.user.id
      );
    }

    await client.query('COMMIT');

    await writeAudit({
      action: 'CREATE_STAFF',
      entityType: 'staff',
      entityId: staff.staff_id,
      performedBy: req.user.id,
      newValue: { fullName: staff.full_name, designation: staff.designation, accountCreated: !!account },
      ip: req.ip,
    });
    if (account) {
      await writeAudit({
        action: 'CREATE_ACCOUNT',
        entityType: 'user_account',
        entityId: account.userId,
        performedBy: req.user.id,
        newValue: { username: account.username, email: account.email, role: account.role, staffId: staff.staff_id },
        ip: req.ip,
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
    await rollback(client);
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
        return res
          .status(400)
          .json({ status: 'error', message: `status must be one of: ${STAFF_STATUSES.join(', ')}` });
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

    const total = await pool.query(`SELECT COUNT(*)::int AS n FROM staff s ${where}`, [
      search,
      status,
      designation,
    ]);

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
      pagination: {
        page,
        limit,
        total: total.rows[0].n,
        totalPages: Math.ceil(total.rows[0].n / limit),
      },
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

// ---------- PUT /api/staff/:id  (send only the fields you want to change) ----------
export async function updateStaff(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid staff id' });

  const { errors, v } = validateStaff(req.body || {}, true);
  if (errors.length) {
    return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
  }
  const columns = Object.keys(v);
  if (columns.length === 0) {
    return res.status(400).json({ status: 'error', message: 'No fields to update' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const old = await client.query(`SELECT ${STAFF_FIELDS} FROM staff WHERE staff_id = $1 FOR UPDATE`, [id]);
    if (!old.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Staff member not found' });
    }

    // column names come from our own validated list above, never from the user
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
      action: 'UPDATE_STAFF',
      entityType: 'staff',
      entityId: id,
      performedBy: req.user.id,
      oldValue: before,
      newValue: after,
      ip: req.ip,
    });

    res.json({ status: 'success', message: 'Staff member updated', data: formatStaff(upd.rows[0]) });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- PATCH /api/staff/:id/status ----------
// Any status other than Active also switches OFF the teacher's login account.
export async function setStaffStatus(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid staff id' });

  const newStatus = req.body && req.body.status;
  if (!STAFF_STATUSES.includes(newStatus)) {
    return res
      .status(400)
      .json({ status: 'error', message: `status must be one of: ${STAFF_STATUSES.join(', ')}` });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const old = await client.query('SELECT status FROM staff WHERE staff_id = $1 FOR UPDATE', [id]);
    if (!old.rows[0]) {
      await client.query('ROLLBACK');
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
      action: 'STAFF_STATUS_CHANGE',
      entityType: 'staff',
      entityId: id,
      performedBy: req.user.id,
      oldValue: { status: old.rows[0].status },
      newValue: { status: newStatus, accountDeactivated },
      ip: req.ip,
    });

    res.json({
      status: 'success',
      message: accountDeactivated
        ? 'Status changed and the login account was deactivated'
        : 'Status changed',
      data: formatStaff(upd.rows[0]),
    });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- POST /api/staff/:id/account  (login for a staff member who has none) ----------
export async function createStaffAccount(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid staff id' });

  const { email, password, username } = req.body || {};
  if (!isValidEmail(email)) {
    return res.status(400).json({
      status: 'error',
      message: 'A valid email address is required',
    });
  }
  if (password !== undefined && password !== null && password !== '') {
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
      return res.status(400).json({
        status: 'error',
        message: 'password must be 8 to 128 characters',
      });
    }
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

    const s = await client.query('SELECT staff_id, status FROM staff WHERE staff_id = $1 FOR UPDATE', [id]);
    if (!s.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Staff member not found' });
    }
    if (s.rows[0].status !== 'Active') {
      await client.query('ROLLBACK');
      return res
        .status(409)
        .json({ status: 'error', message: 'Only an Active staff member can get a login account' });
    }

    const account = await insertTeacherAccount(
      client,
      id,
      {
        email,
        password: password || null,
        username: username || null,
      },
      req.user.id
    );
    await client.query('COMMIT');

    await writeAudit({
      action: 'CREATE_ACCOUNT',
      entityType: 'user_account',
      entityId: account.userId,
      performedBy: req.user.id,
      newValue: { username: account.username, email: account.email, role: account.role, staffId: id },
      ip: req.ip,
    });

    res.status(201).json({
      status: 'success',
      message: account.tempPassword
        ? 'Login account created. Give the temporary password to the teacher.'
        : 'Login account created.',
      data: { account },
    });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}