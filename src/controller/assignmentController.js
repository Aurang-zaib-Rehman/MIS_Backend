import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate, getPagination } from '../utils/helper.js';

const SELECT_ASSIGNMENT = `
  SELECT a.assignment_id, a.staff_id, st.full_name AS teacher_name,
         a.course_id, c.subject_title,
         a.darja_id, d.darja_name,
         a.session_id, ses.session_name,
         a.assigned_from, a.assigned_to, a.is_active
    FROM subject_assignment a
    JOIN staff st             ON st.staff_id = a.staff_id
    JOIN course c             ON c.course_id = a.course_id
    JOIN darja d              ON d.darja_id = a.darja_id
    JOIN academic_session ses ON ses.session_id = a.session_id`;

const format = (r) => ({
  id: r.assignment_id,
  teacher: { id: r.staff_id, fullName: r.teacher_name },
  subject: { id: r.course_id, title: r.subject_title },
  darja: { id: r.darja_id, name: r.darja_name },
  session: { id: r.session_id, name: r.session_name },
  assignedFrom: r.assigned_from,
  assignedTo: r.assigned_to,
  isActive: r.is_active,
});

async function fetchAssignment(db, id) {
  const { rows } = await db.query(`${SELECT_ASSIGNMENT} WHERE a.assignment_id = $1`, [id]);
  return rows[0] ? format(rows[0]) : null;
}

async function rollback(client) {
  try {
    await client.query('ROLLBACK');
  } catch {
    /* ignore */
  }
}

const isId = (n) => Number.isInteger(n) && n > 0 && n <= 2147483647;

// ---------- POST /api/assignments ----------
// body: { staffId, courseId, sessionId (optional, default = Active session), assignedFrom (optional) }
// The darja is taken from the subject automatically.
export async function createAssignment(req, res, next) {
  const body = req.body || {};
  const errors = [];
  if (!isId(body.staffId)) errors.push('staffId is required (whole number)');
  if (!isId(body.courseId)) errors.push('courseId is required (whole number)');
  if (body.sessionId !== undefined && !isId(body.sessionId)) errors.push('sessionId must be a whole number');
  if (body.assignedFrom !== undefined && !isValidDate(body.assignedFrom)) {
    errors.push('assignedFrom must be a real date like 2026-04-01');
  }
  if (errors.length) {
    return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // locking the subject row stops two admins assigning two teachers at the same moment
    const course = await client.query(
      'SELECT course_id, darja_id, status FROM course WHERE course_id = $1 FOR UPDATE',
      [body.courseId]
    );
    if (!course.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Subject not found' });
    }
    if (course.rows[0].status !== 'Active') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'This subject is Inactive' });
    }

    const staff = await client.query('SELECT status FROM staff WHERE staff_id = $1', [body.staffId]);
    if (!staff.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Teacher not found' });
    }
    if (staff.rows[0].status !== 'Active') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Teacher is ${staff.rows[0].status}, only an Active teacher can be assigned` });
    }

    let sessionId = body.sessionId;
    if (sessionId === undefined) {
      const act = await client.query("SELECT session_id FROM academic_session WHERE status = 'Active'");
      if (!act.rows[0]) {
        await client.query('ROLLBACK');
        return res.status(409).json({ status: 'error', message: 'There is no Active session. Create or activate one first' });
      }
      sessionId = act.rows[0].session_id;
    } else {
      const ses = await client.query('SELECT session_id FROM academic_session WHERE session_id = $1', [sessionId]);
      if (!ses.rows[0]) {
        await client.query('ROLLBACK');
        return res.status(404).json({ status: 'error', message: 'Session not found' });
      }
    }

    const existing = await client.query(
      'SELECT 1 FROM subject_assignment WHERE course_id = $1 AND session_id = $2 AND is_active',
      [body.courseId, sessionId]
    );
    if (existing.rowCount > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'This subject already has an active teacher in this session. End that assignment first' });
    }

    const ins = await client.query(
      `INSERT INTO subject_assignment (staff_id, course_id, darja_id, session_id, assigned_from)
       VALUES ($1, $2, $3, $4, COALESCE($5::date, CURRENT_DATE))
       RETURNING assignment_id`,
      [body.staffId, body.courseId, course.rows[0].darja_id, sessionId, body.assignedFrom ?? null]
    );

    const data = await fetchAssignment(client, ins.rows[0].assignment_id);
    await client.query('COMMIT');

    await writeAudit({
      action: 'CREATE_ASSIGNMENT',
      entityType: 'subject_assignment',
      entityId: data.id,
      performedBy: req.user.id,
      newValue: { staffId: body.staffId, courseId: body.courseId, sessionId },
      ip: req.ip,
    });

    res.status(201).json({ status: 'success', message: 'Subject assigned to teacher', data });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- GET /api/assignments?sessionId=&staffId=&darjaId=&courseId=&active=true|false&page=&limit= ----------
export async function listAssignments(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);

    const ids = {};
    for (const key of ['sessionId', 'staffId', 'darjaId', 'courseId']) {
      ids[key] = null;
      if (req.query[key] !== undefined) {
        ids[key] = parseId(req.query[key]);
        if (!ids[key]) return res.status(400).json({ status: 'error', message: `Invalid ${key}` });
      }
    }
    let active = null;
    if (req.query.active !== undefined) {
      if (!['true', 'false'].includes(req.query.active)) {
        return res.status(400).json({ status: 'error', message: 'active must be true or false' });
      }
      active = req.query.active === 'true';
    }

    const where = `
      WHERE ($1::int IS NULL OR a.session_id = $1)
        AND ($2::int IS NULL OR a.staff_id = $2)
        AND ($3::int IS NULL OR a.darja_id = $3)
        AND ($4::int IS NULL OR a.course_id = $4)
        AND ($5::boolean IS NULL OR a.is_active = $5)`;
    const params = [ids.sessionId, ids.staffId, ids.darjaId, ids.courseId, active];

    const total = await pool.query(`SELECT COUNT(*)::int AS n FROM subject_assignment a ${where}`, params);
    const { rows } = await pool.query(
      `${SELECT_ASSIGNMENT} ${where}
        ORDER BY ses.start_date DESC, d.level_order, c.subject_title, a.assignment_id
        LIMIT $6 OFFSET $7`,
      [...params, limit, offset]
    );

    res.json({
      status: 'success',
      data: rows.map(format),
      pagination: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- PATCH /api/assignments/:id/end   body: { assignedTo (optional, default today) } ----------
// Ends the assignment but keeps it as history. To change the teacher: end the old one, create a new one.
export async function endAssignment(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid assignment id' });

  const assignedTo = req.body && req.body.assignedTo;
  if (assignedTo !== undefined && !isValidDate(assignedTo)) {
    return res.status(400).json({ status: 'error', message: 'assignedTo must be a real date like 2026-09-30' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const old = await client.query(
      'SELECT is_active, assigned_from FROM subject_assignment WHERE assignment_id = $1 FOR UPDATE',
      [id]
    );
    if (!old.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Assignment not found' });
    }
    if (!old.rows[0].is_active) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'This assignment has already ended' });
    }
    if (assignedTo !== undefined && assignedTo < old.rows[0].assigned_from) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `assignedTo cannot be before the start date (${old.rows[0].assigned_from})` });
    }

    // if no end date is sent, use today (but never earlier than the start date)
    await client.query(
      `UPDATE subject_assignment
          SET is_active = false,
              assigned_to = COALESCE($2::date, GREATEST(CURRENT_DATE, assigned_from))
        WHERE assignment_id = $1`,
      [id, assignedTo ?? null]
    );

    const data = await fetchAssignment(client, id);
    await client.query('COMMIT');

    await writeAudit({
      action: 'END_ASSIGNMENT',
      entityType: 'subject_assignment',
      entityId: id,
      oldValue: { isActive: true },
      newValue: { isActive: false, assignedTo: data.assignedTo },
      performedBy: req.user.id,
      ip: req.ip,
    });

    res.json({ status: 'success', message: 'Assignment ended (kept as history)', data });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}