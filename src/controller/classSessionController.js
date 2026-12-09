import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate, getPagination } from '../utils/helper.js';

const DAY_NAMES = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const MAX_DAYS = 62; // generate at most about 2 months at a time

const SELECT_CS = `
  SELECT cs.class_session_id, cs.session_date, cs.status, cs.actual_start, cs.actual_end,
         cs.edit_allowed_until,
         t.timetable_id, t.day_of_week, t.period_number, t.start_time, t.end_time,
         t.darja_id, d.darja_name, t.course_id, c.subject_title,
         t.staff_id, st.full_name AS teacher_name, t.room_id, r.room_name
    FROM class_session cs
    JOIN timetable t ON t.timetable_id = cs.timetable_id
    JOIN darja d  ON d.darja_id = t.darja_id
    JOIN course c ON c.course_id = t.course_id
    JOIN staff st ON st.staff_id = t.staff_id
    JOIN room r   ON r.room_id = t.room_id`;

const hhmm = (t) => (t ? String(t).slice(0, 5) : null);

const format = (r) => ({
  id: r.class_session_id,
  date: r.session_date,
  dayName: DAY_NAMES[r.day_of_week],
  status: r.status,
  periodNumber: r.period_number,
  startTime: hhmm(r.start_time),
  endTime: hhmm(r.end_time),
  actualStart: hhmm(r.actual_start),
  actualEnd: hhmm(r.actual_end),
  editAllowedUntil: r.edit_allowed_until,
  timetableId: r.timetable_id,
  darja: { id: r.darja_id, name: r.darja_name },
  subject: { id: r.course_id, title: r.subject_title },
  teacher: { id: r.staff_id, fullName: r.teacher_name },
  room: { id: r.room_id, name: r.room_name },
});

const isId = (n) => Number.isInteger(n) && n > 0 && n <= 2147483647;

// ---------- POST /api/class-sessions/generate ----------
// body: { fromDate, toDate, darjaId (optional), sessionId (optional, default Active session) }
export async function generateSessions(req, res, next) {
  try {
    const b = req.body || {};
    const errors = [];
    if (!isValidDate(b.fromDate)) errors.push('fromDate must be a real date like 2026-04-06');
    if (!isValidDate(b.toDate)) errors.push('toDate must be a real date like 2026-04-30');
    if (b.darjaId !== undefined && !isId(b.darjaId)) errors.push('darjaId must be a whole number');
    if (b.sessionId !== undefined && !isId(b.sessionId)) errors.push('sessionId must be a whole number');
    if (errors.length === 0) {
      const days = (Date.parse(`${b.toDate}T00:00:00Z`) - Date.parse(`${b.fromDate}T00:00:00Z`)) / 86400000;
      if (days < 0) errors.push('toDate cannot be before fromDate');
      else if (days + 1 > MAX_DAYS) errors.push(`You can generate at most ${MAX_DAYS} days at a time`);
    }
    if (errors.length) {
      return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    }

    let ses;
    if (b.sessionId === undefined) {
      ses = await pool.query("SELECT session_id, start_date, end_date FROM academic_session WHERE status = 'Active'");
      if (!ses.rows[0]) {
        return res.status(409).json({ status: 'error', message: 'There is no Active session. Create or activate one first' });
      }
    } else {
      ses = await pool.query('SELECT session_id, start_date, end_date FROM academic_session WHERE session_id = $1', [b.sessionId]);
      if (!ses.rows[0]) return res.status(404).json({ status: 'error', message: 'Session not found' });
    }
    const s = ses.rows[0];

    if (b.fromDate < s.start_date || b.toDate > s.end_date) {
      return res.status(400).json({
        status: 'error',
        message: `Dates must be inside the session (${s.start_date} to ${s.end_date})`,
      });
    }

    if (b.darjaId !== undefined) {
      const dj = await pool.query('SELECT 1 FROM darja WHERE darja_id = $1', [b.darjaId]);
      if (!dj.rows[0]) return res.status(404).json({ status: 'error', message: 'Darja not found' });
    }

    const slots = await pool.query(
      `SELECT COUNT(*)::int AS n FROM timetable
        WHERE is_active AND session_id = $1 AND ($2::int IS NULL OR darja_id = $2)`,
      [s.session_id, b.darjaId ?? null]
    );
    if (slots.rows[0].n === 0) {
      return res.status(409).json({ status: 'error', message: 'There are no active timetable slots to generate from' });
    }

    const ins = await pool.query(
      `INSERT INTO class_session (timetable_id, session_date)
       SELECT t.timetable_id, g.d::date
         FROM timetable t
         CROSS JOIN generate_series($2::date, $3::date, interval '1 day') AS g(d)
        WHERE t.is_active
          AND t.session_id = $1
          AND ($4::int IS NULL OR t.darja_id = $4)
          AND EXTRACT(ISODOW FROM g.d)::int = t.day_of_week
          AND g.d::date >= t.effective_from
          AND (t.effective_to IS NULL OR g.d::date <= t.effective_to)
       ON CONFLICT (timetable_id, session_date) DO NOTHING
       RETURNING class_session_id`,
      [s.session_id, b.fromDate, b.toDate, b.darjaId ?? null]
    );

    await writeAudit({
      action: 'GENERATE_CLASS_SESSIONS',
      entityType: 'class_session',
      performedBy: req.user.id,
      newValue: { fromDate: b.fromDate, toDate: b.toDate, darjaId: b.darjaId ?? null, created: ins.rowCount },
      ip: req.ip,
    });

    res.status(201).json({
      status: 'success',
      message: ins.rowCount === 0 ? 'Nothing new to create. Classes already exist for these dates' : `${ins.rowCount} classes created`,
      data: { created: ins.rowCount, fromDate: b.fromDate, toDate: b.toDate },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/class-sessions?fromDate=&toDate=&darjaId=&staffId=&status=&page=&limit= ----------
export async function listSessions(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);

    const ids = {};
    for (const key of ['darjaId', 'staffId']) {
      ids[key] = null;
      if (req.query[key] !== undefined) {
        ids[key] = parseId(req.query[key]);
        if (!ids[key]) return res.status(400).json({ status: 'error', message: `Invalid ${key}` });
      }
    }
    for (const key of ['fromDate', 'toDate']) {
      if (req.query[key] !== undefined && !isValidDate(req.query[key])) {
        return res.status(400).json({ status: 'error', message: `${key} must be a real date like 2026-04-06` });
      }
    }
    const status = req.query.status ?? null;
    if (status !== null && !['Scheduled', 'Held', 'Cancelled'].includes(status)) {
      return res.status(400).json({ status: 'error', message: 'status must be Scheduled, Held or Cancelled' });
    }

    const where = `
      WHERE ($1::date IS NULL OR cs.session_date >= $1)
        AND ($2::date IS NULL OR cs.session_date <= $2)
        AND ($3::int IS NULL OR t.darja_id = $3)
        AND ($4::int IS NULL OR t.staff_id = $4)
        AND ($5::text IS NULL OR cs.status = $5)`;
    const params = [req.query.fromDate ?? null, req.query.toDate ?? null, ids.darjaId, ids.staffId, status];

    const total = await pool.query(
      `SELECT COUNT(*)::int AS n FROM class_session cs JOIN timetable t ON t.timetable_id = cs.timetable_id ${where}`,
      params
    );
    const { rows } = await pool.query(
      `${SELECT_CS} ${where} ORDER BY cs.session_date, t.start_time, d.darja_name, cs.class_session_id LIMIT $6 OFFSET $7`,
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

// ---------- GET /api/class-sessions/:id ----------
export async function getSession(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid class id' });
    const { rows } = await pool.query(`${SELECT_CS} WHERE cs.class_session_id = $1`, [id]);
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Class not found' });
    res.json({ status: 'success', data: format(rows[0]) });
  } catch (err) {
    next(err);
  }
}

// ---------- PATCH /api/class-sessions/:id/cancel ----------
// Only a 'Scheduled' class can be cancelled (a 'Held' class has attendance and stays as history).
export async function cancelSession(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid class id' });

    const upd = await pool.query(
      `UPDATE class_session SET status = 'Cancelled'
        WHERE class_session_id = $1 AND status = 'Scheduled' RETURNING class_session_id`,
      [id]
    );
    if (!upd.rows[0]) {
      const ex = await pool.query('SELECT status FROM class_session WHERE class_session_id = $1', [id]);
      if (!ex.rows[0]) return res.status(404).json({ status: 'error', message: 'Class not found' });
      return res.status(409).json({ status: 'error', message: `Only a Scheduled class can be cancelled. This class is ${ex.rows[0].status}` });
    }

    await writeAudit({
      action: 'CANCEL_CLASS_SESSION',
      entityType: 'class_session',
      entityId: id,
      performedBy: req.user.id,
      newValue: { status: 'Cancelled' },
      ip: req.ip,
    });

    const { rows } = await pool.query(`${SELECT_CS} WHERE cs.class_session_id = $1`, [id]);
    res.json({ status: 'success', message: 'Class cancelled', data: format(rows[0]) });
  } catch (err) {
    next(err);
  }
}