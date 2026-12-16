import pool from '../../config/db.js';
import { writeAudit } from '../../audit/audit.js';
import { safeRollback } from '../../utils/dbTransaction.js';
import { parseId, getPagination } from '../../utils/helper.js';
import {
  STUDENT_STATUSES,
  SELECT_STUDENT,
  formatStudent,
  fetchStudent,
  validateStudent,
} from './studentHelpers.js';

// ---------- GET /api/students?q=&status=&departmentId=&page=&limit= ----------
export async function listStudents(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const q = typeof req.query.q === 'string' && req.query.q.trim() ? req.query.q.trim() : null;
    const search = q ? `%${q.replace(/[\\%_]/g, '\\$&')}%` : null;

    let status = null;
    if (req.query.status !== undefined) {
      if (!STUDENT_STATUSES.includes(req.query.status)) {
        return res.status(400).json({ status: 'error', message: `status must be one of: ${STUDENT_STATUSES.join(', ')}` });
      }
      status = req.query.status;
    }
    let departmentId = null;
    if (req.query.departmentId !== undefined) {
      departmentId = parseId(req.query.departmentId);
      if (!departmentId) return res.status(400).json({ status: 'error', message: 'Invalid departmentId' });
    }

    const where = `
      WHERE ($1::text IS NULL OR s.full_name ILIKE $1 OR s.admission_no ILIKE $1
             OR s.cnic_form_b ILIKE $1 OR s.contact_number ILIKE $1 OR g.full_name ILIKE $1)
        AND ($2::text IS NULL OR s.status = $2)
        AND ($3::int IS NULL OR s.department_id = $3)`;

    const total = await pool.query(
      `SELECT COUNT(*)::int AS n FROM student s JOIN guardian g ON g.guardian_id = s.guardian_id ${where}`,
      [search, status, departmentId]
    );
    const { rows } = await pool.query(
      `${SELECT_STUDENT} ${where} ORDER BY s.full_name, s.student_id LIMIT $4 OFFSET $5`,
      [search, status, departmentId, limit, offset]
    );

    res.json({
      status: 'success',
      data: rows.map(formatStudent),
      pagination: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/students/:id ----------
export async function getStudent(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid student id' });

    const student = await fetchStudent(pool, id);
    if (!student) return res.status(404).json({ status: 'error', message: 'Student not found' });
    res.json({ status: 'success', data: student });
  } catch (err) {
    next(err);
  }
}

// ---------- PUT /api/students/:id ----------
export async function updateStudent(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid student id' });

  const body = req.body || {};
  for (const [key, why] of [
    ['admissionNo', 'The admission number cannot be changed'],
    ['departmentId', 'The department changes through enrollment/transfer, so history is kept'],
    ['guardian', 'Guardian details are changed separately'],
    ['status', 'Use PATCH /api/students/:id/status'],
  ]) {
    if (body[key] !== undefined) return res.status(400).json({ status: 'error', message: why });
  }

  const { errors, v } = validateStudent(body, true);
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
  const columns = Object.keys(v);
  if (columns.length === 0) return res.status(400).json({ status: 'error', message: 'No fields to update' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const old = await client.query(
      `SELECT ${columns.join(', ')}, date_of_birth, admission_date FROM student WHERE student_id = $1 FOR UPDATE`,
      [id]
    );
    if (!old.rows[0]) {
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Student not found' });
    }
    const dob = v.date_of_birth ?? old.rows[0].date_of_birth;
    const adm = v.admission_date ?? old.rows[0].admission_date;
    if (adm < dob) {
      await safeRollback(client);
      return res.status(400).json({ status: 'error', message: 'admissionDate cannot be before dateOfBirth' });
    }

    const setSql = columns.map((c, i) => `${c} = $${i + 2}`).join(', ');
    await client.query(`UPDATE student SET ${setSql} WHERE student_id = $1`, [id, ...columns.map((c) => v[c])]);
    const student = await fetchStudent(client, id);
    await client.query('COMMIT');

    const before = {};
    const after = {};
    for (const c of columns) {
      const same = c === 'monthly_fee' ? Number(old.rows[0][c]) === Number(v[c]) : String(old.rows[0][c]) === String(v[c]);
      if (!same) {
        before[c] = old.rows[0][c];
        after[c] = v[c];
      }
    }
    if (Object.keys(after).length > 0) {
      await writeAudit({
        action: 'UPDATE_STUDENT', entityType: 'student', entityId: id,
        performedBy: req.user.id, oldValue: before, newValue: after, ip: req.ip,
      });
    }
    res.json({ status: 'success', message: 'Student updated', data: student });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- PATCH /api/students/:id/status ----------
export async function setStudentStatus(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid student id' });

  const newStatus = req.body && req.body.status;
  if (!['Active', 'Suspended'].includes(newStatus)) {
    return res.status(400).json({ status: 'error', message: 'status must be Active or Suspended' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const old = await client.query('SELECT status FROM student WHERE student_id = $1 FOR UPDATE', [id]);
    if (!old.rows[0]) {
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Student not found' });
    }
    if (!['Active', 'Suspended'].includes(old.rows[0].status)) {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: `This student is ${old.rows[0].status}, so the status cannot be changed here` });
    }

    await client.query('UPDATE student SET status = $2 WHERE student_id = $1', [id, newStatus]);
    await client.query('UPDATE user_account SET is_active = $2 WHERE student_id = $1', [id, newStatus === 'Active']);
    const student = await fetchStudent(client, id);
    await client.query('COMMIT');

    await writeAudit({
      action: 'STUDENT_STATUS_CHANGE', entityType: 'student', entityId: id,
      performedBy: req.user.id, oldValue: { status: old.rows[0].status }, newValue: { status: newStatus }, ip: req.ip,
    });
    res.json({ status: 'success', message: `Student is now ${newStatus}`, data: student });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}
