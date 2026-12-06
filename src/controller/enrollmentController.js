import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate, getPagination } from '../utils/helper.js';

const ENROLL_STATUSES = ['Current', 'Completed', 'Transferred'];

const SELECT_ENROLLMENT = `
  SELECT e.enrollment_id, e.student_id, s.admission_no, s.full_name AS student_name,
         e.darja_id, d.darja_name, dep.department_name,
         e.session_id, ses.session_name,
         e.enrollment_date, e.promotion_date, e.status, e.promotion_status, e.remarks
    FROM student_enrollment e
    JOIN student s          ON s.student_id = e.student_id
    JOIN darja d            ON d.darja_id = e.darja_id
    JOIN department dep     ON dep.department_id = d.department_id
    JOIN academic_session ses ON ses.session_id = e.session_id`;

const format = (r) => ({
  id: r.enrollment_id,
  student: { id: r.student_id, admissionNo: r.admission_no, fullName: r.student_name },
  darja: { id: r.darja_id, name: r.darja_name, department: r.department_name },
  session: { id: r.session_id, name: r.session_name },
  enrollmentDate: r.enrollment_date,
  promotionDate: r.promotion_date,
  status: r.status,
  promotionStatus: r.promotion_status,
  remarks: r.remarks,
});

async function fetchEnrollment(db, id) {
  const { rows } = await db.query(`${SELECT_ENROLLMENT} WHERE e.enrollment_id = $1`, [id]);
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

function checkRemarks(remarks, errors) {
  if (remarks === undefined || remarks === null || remarks === '') return null;
  if (typeof remarks !== 'string' || remarks.trim().length > 500) {
    errors.push('remarks must be text up to 500 characters');
    return null;
  }
  return remarks.trim();
}

// ---------- POST /api/enrollments ----------
// body: { studentId, darjaId, sessionId (optional, default = Active session), enrollmentDate (optional), remarks (optional) }
export async function createEnrollment(req, res, next) {
  const body = req.body || {};
  const errors = [];
  if (!isId(body.studentId)) errors.push('studentId is required (whole number)');
  if (!isId(body.darjaId)) errors.push('darjaId is required (whole number)');
  if (body.sessionId !== undefined && !isId(body.sessionId)) errors.push('sessionId must be a whole number');
  if (body.enrollmentDate !== undefined && !isValidDate(body.enrollmentDate)) {
    errors.push('enrollmentDate must be a real date like 2026-04-01');
  }
  const remarks = checkRemarks(body.remarks, errors);
  if (errors.length) {
    return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const st = await client.query(
      'SELECT student_id, status, department_id FROM student WHERE student_id = $1 FOR UPDATE',
      [body.studentId]
    );
    if (!st.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Student not found' });
    }
    if (st.rows[0].status !== 'Active') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Student is ${st.rows[0].status}, only an Active student can be enrolled` });
    }

    const dj = await client.query('SELECT darja_id, department_id FROM darja WHERE darja_id = $1', [body.darjaId]);
    if (!dj.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Darja not found' });
    }
    if (dj.rows[0].department_id !== st.rows[0].department_id) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: "This darja belongs to a different department than the student's department" });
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

    const cur = await client.query(
      "SELECT 1 FROM student_enrollment WHERE student_id = $1 AND status = 'Current'",
      [body.studentId]
    );
    if (cur.rowCount > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'Student already has a Current enrollment. Use transfer to move them to another darja' });
    }

    const ins = await client.query(
      `INSERT INTO student_enrollment (student_id, darja_id, session_id, enrollment_date, remarks)
       VALUES ($1, $2, $3, COALESCE($4::date, CURRENT_DATE), $5)
       RETURNING enrollment_id`,
      [body.studentId, body.darjaId, sessionId, body.enrollmentDate ?? null, remarks]
    );

    const data = await fetchEnrollment(client, ins.rows[0].enrollment_id);
    await client.query('COMMIT');

    await writeAudit({
      action: 'CREATE_ENROLLMENT',
      entityType: 'student_enrollment',
      entityId: data.id,
      performedBy: req.user.id,
      newValue: { studentId: body.studentId, darjaId: body.darjaId, sessionId },
      ip: req.ip,
    });

    res.status(201).json({ status: 'success', message: 'Student enrolled', data });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- GET /api/enrollments?q=&sessionId=&darjaId=&studentId=&status=&page=&limit= ----------
export async function listEnrollments(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);

    const ids = {};
    for (const key of ['sessionId', 'darjaId', 'studentId']) {
      ids[key] = null;
      if (req.query[key] !== undefined) {
        ids[key] = parseId(req.query[key]);
        if (!ids[key]) return res.status(400).json({ status: 'error', message: `Invalid ${key}` });
      }
    }
    let status = null;
    if (req.query.status !== undefined) {
      if (!ENROLL_STATUSES.includes(req.query.status)) {
        return res.status(400).json({ status: 'error', message: `status must be one of: ${ENROLL_STATUSES.join(', ')}` });
      }
      status = req.query.status;
    }
    const q = typeof req.query.q === 'string' && req.query.q.trim() ? req.query.q.trim() : null;
    const search = q ? `%${q.replace(/[\\%_]/g, '\\$&')}%` : null;

    const where = `
      WHERE ($1::int IS NULL OR e.session_id = $1)
        AND ($2::int IS NULL OR e.darja_id = $2)
        AND ($3::int IS NULL OR e.student_id = $3)
        AND ($4::text IS NULL OR e.status = $4)
        AND ($5::text IS NULL OR s.full_name ILIKE $5 OR s.admission_no ILIKE $5)`;
    const params = [ids.sessionId, ids.darjaId, ids.studentId, status, search];

    const total = await pool.query(
      `SELECT COUNT(*)::int AS n FROM student_enrollment e JOIN student s ON s.student_id = e.student_id ${where}`,
      params
    );
    const { rows } = await pool.query(
      `${SELECT_ENROLLMENT} ${where} ORDER BY ses.start_date DESC, d.level_order, s.full_name, e.enrollment_id LIMIT $6 OFFSET $7`,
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

// ---------- PATCH /api/enrollments/:id/transfer   body: { darjaId, remarks (optional) } ----------
// Moves a student to another darja (same department, same session).
// The old row stays as history with status "Transferred", and a new Current row is created.
export async function transferEnrollment(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid enrollment id' });

  const body = req.body || {};
  const errors = [];
  if (!isId(body.darjaId)) errors.push('darjaId is required (whole number)');
  const remarks = checkRemarks(body.remarks, errors);
  if (errors.length) {
    return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const old = await client.query(
      `SELECT e.enrollment_id, e.student_id, e.darja_id, e.session_id, e.status, s.department_id
         FROM student_enrollment e
         JOIN student s ON s.student_id = e.student_id
        WHERE e.enrollment_id = $1
          FOR UPDATE OF e`,
      [id]
    );
    const e = old.rows[0];
    if (!e) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Enrollment not found' });
    }
    if (e.status !== 'Current') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Only a Current enrollment can be transferred (this one is ${e.status})` });
    }
    if (body.darjaId === e.darja_id) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'The student is already in this darja' });
    }

    const dj = await client.query('SELECT darja_id, department_id FROM darja WHERE darja_id = $1', [body.darjaId]);
    if (!dj.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Darja not found' });
    }
    if (dj.rows[0].department_id !== e.department_id) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: "This darja belongs to a different department than the student's department" });
    }

    await client.query("UPDATE student_enrollment SET status = 'Transferred' WHERE enrollment_id = $1", [id]);
    const ins = await client.query(
      `INSERT INTO student_enrollment (student_id, darja_id, session_id, remarks)
       VALUES ($1, $2, $3, $4)
       RETURNING enrollment_id`,
      [e.student_id, body.darjaId, e.session_id, remarks]
    );

    const data = await fetchEnrollment(client, ins.rows[0].enrollment_id);
    await client.query('COMMIT');

    await writeAudit({
      action: 'TRANSFER_ENROLLMENT',
      entityType: 'student_enrollment',
      entityId: data.id,
      performedBy: req.user.id,
      oldValue: { enrollmentId: id, darjaId: e.darja_id },
      newValue: { enrollmentId: data.id, darjaId: body.darjaId },
      ip: req.ip,
    });

    res.status(201).json({ status: 'success', message: 'Student transferred. The old record is kept as history', data });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}