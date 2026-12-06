import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId } from '../utils/helper.js';

const STATUSES = ['Active', 'Inactive'];

const format = (r) => ({
  id: r.course_id,
  darjaId: r.darja_id,
  darjaName: r.darja_name,
  subjectTitle: r.subject_title,
  creditHours: r.credit_hours === null ? null : Number(r.credit_hours),
  status: r.status,
});

function validCredit(n) {
  return typeof n === 'number' && n > 0 && n <= 99.9 && Math.abs(Math.round(n * 10) - n * 10) < 1e-9;
}

function validate(body, partial) {
  const errors = [];
  const v = {};

  if (!partial) {
    if (body.darjaId === undefined) errors.push('darjaId is required');
    if (body.subjectTitle === undefined) errors.push('subjectTitle is required');
  }
  if (body.darjaId !== undefined) {
    if (!Number.isInteger(body.darjaId) || body.darjaId < 1) errors.push('darjaId must be a whole number');
    else v.darja_id = body.darjaId;
  }
  if (body.subjectTitle !== undefined) {
    const s = typeof body.subjectTitle === 'string' ? body.subjectTitle.trim() : '';
    if (s.length < 2 || s.length > 150) errors.push('subjectTitle must be 2 to 150 characters');
    else v.subject_title = s;
  }
  if (body.creditHours !== undefined) {
    if (body.creditHours === null) v.credit_hours = null;
    else if (!validCredit(body.creditHours)) errors.push('creditHours must be a number from 0.1 to 99.9 (one decimal)');
    else v.credit_hours = body.creditHours;
  }
  return { errors, v };
}

const SELECT_JOINED = `
  SELECT c.course_id, c.darja_id, d.darja_name, c.subject_title, c.credit_hours, c.status
    FROM course c
    JOIN darja d ON d.darja_id = c.darja_id`;

// POST /api/courses
export async function createCourse(req, res, next) {
  try {
    const { errors, v } = validate(req.body || {}, false);
    if (errors.length) {
      return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    }

    const { rows } = await pool.query(
      `WITH ins AS (
         INSERT INTO course (darja_id, subject_title, credit_hours)
         VALUES ($1, $2, $3)
         RETURNING course_id, darja_id, subject_title, credit_hours, status
       )
       SELECT ins.*, d.darja_name FROM ins JOIN darja d ON d.darja_id = ins.darja_id`,
      [v.darja_id, v.subject_title, v.credit_hours ?? null]
    );

    await writeAudit({
      action: 'CREATE_COURSE',
      entityType: 'course',
      entityId: rows[0].course_id,
      performedBy: req.user.id,
      newValue: { subjectTitle: rows[0].subject_title, darjaId: rows[0].darja_id },
      ip: req.ip,
    });

    res.status(201).json({ status: 'success', message: 'Subject created', data: format(rows[0]) });
  } catch (err) {
    if (err.code === '23503') {
      return res.status(404).json({ status: 'error', message: 'Darja not found' });
    }
    next(err);
  }
}

// GET /api/courses?darjaId=1&status=Active
export async function listCourses(req, res, next) {
  try {
    let darjaId = null;
    if (req.query.darjaId !== undefined) {
      darjaId = parseId(req.query.darjaId);
      if (!darjaId) return res.status(400).json({ status: 'error', message: 'Invalid darjaId' });
    }
    let status = null;
    if (req.query.status !== undefined) {
      if (!STATUSES.includes(req.query.status)) {
        return res.status(400).json({ status: 'error', message: 'status must be Active or Inactive' });
      }
      status = req.query.status;
    }

    const { rows } = await pool.query(
      `${SELECT_JOINED}
        WHERE ($1::int IS NULL OR c.darja_id = $1)
          AND ($2::text IS NULL OR c.status = $2)
        ORDER BY d.level_order, d.darja_name, c.subject_title`,
      [darjaId, status]
    );
    res.json({ status: 'success', data: rows.map(format) });
  } catch (err) {
    next(err);
  }
}

// PUT /api/courses/:id   (you can change subjectTitle and creditHours)
export async function updateCourse(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid subject id' });

    const body = req.body || {};
    if (body.darjaId !== undefined) {
      return res.status(400).json({ status: 'error', message: 'A subject cannot be moved to another darja' });
    }
    const { errors, v } = validate(body, true);
    if (errors.length) {
      return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    }
    const columns = Object.keys(v);
    if (columns.length === 0) {
      return res.status(400).json({ status: 'error', message: 'No fields to update' });
    }

    // column names come from our own validated list above, never from the user
    const setSql = columns.map((c, i) => `${c} = $${i + 2}`).join(', ');
    const { rows } = await pool.query(
      `WITH upd AS (
         UPDATE course SET ${setSql} WHERE course_id = $1
         RETURNING course_id, darja_id, subject_title, credit_hours, status
       )
       SELECT upd.*, d.darja_name FROM upd JOIN darja d ON d.darja_id = upd.darja_id`,
      [id, ...columns.map((c) => v[c])]
    );
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Subject not found' });

    await writeAudit({
      action: 'UPDATE_COURSE',
      entityType: 'course',
      entityId: id,
      performedBy: req.user.id,
      newValue: v,
      ip: req.ip,
    });

    res.json({ status: 'success', message: 'Subject updated', data: format(rows[0]) });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/courses/:id/status   body: { "status": "Active" | "Inactive" }
export async function setCourseStatus(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid subject id' });

    const status = req.body && req.body.status;
    if (!STATUSES.includes(status)) {
      return res.status(400).json({ status: 'error', message: 'status must be Active or Inactive' });
    }

    const { rows } = await pool.query(
      `WITH upd AS (
         UPDATE course SET status = $2 WHERE course_id = $1
         RETURNING course_id, darja_id, subject_title, credit_hours, status
       )
       SELECT upd.*, d.darja_name FROM upd JOIN darja d ON d.darja_id = upd.darja_id`,
      [id, status]
    );
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Subject not found' });

    await writeAudit({
      action: 'COURSE_STATUS_CHANGE',
      entityType: 'course',
      entityId: id,
      performedBy: req.user.id,
      newValue: { status },
      ip: req.ip,
    });

    res.json({ status: 'success', message: `Subject is now ${status}`, data: format(rows[0]) });
  } catch (err) {
    next(err);
  }
}