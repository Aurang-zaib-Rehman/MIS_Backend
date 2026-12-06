import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate, getPagination } from '../utils/helper.js';

const DAY_NAMES = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const SELECT_SLOT = `
  SELECT t.timetable_id, t.session_id, ses.session_name,
         t.darja_id, d.darja_name,
         t.course_id, c.subject_title,
         t.staff_id, st.full_name AS teacher_name,
         t.room_id, r.room_name,
         t.day_of_week, t.period_number, t.start_time, t.end_time,
         t.effective_from, t.effective_to, t.is_active
    FROM timetable t
    JOIN academic_session ses ON ses.session_id = t.session_id
    JOIN darja d  ON d.darja_id = t.darja_id
    JOIN course c ON c.course_id = t.course_id
    JOIN staff st ON st.staff_id = t.staff_id
    JOIN room r   ON r.room_id = t.room_id`;

const hhmm = (t) => String(t).slice(0, 5);

const format = (r) => ({
  id: r.timetable_id,
  session: { id: r.session_id, name: r.session_name },
  darja: { id: r.darja_id, name: r.darja_name },
  subject: { id: r.course_id, title: r.subject_title },
  teacher: { id: r.staff_id, fullName: r.teacher_name },
  room: { id: r.room_id, name: r.room_name },
  dayOfWeek: r.day_of_week,
  dayName: DAY_NAMES[r.day_of_week],
  periodNumber: r.period_number,
  startTime: hhmm(r.start_time),
  endTime: hhmm(r.end_time),
  effectiveFrom: r.effective_from,
  effectiveTo: r.effective_to,
  isActive: r.is_active,
});

async function fetchSlot(db, id) {
  const { rows } = await db.query(`${SELECT_SLOT} WHERE t.timetable_id = $1`, [id]);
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
const isTime = (s) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);

// Finds the teacher that is currently assigned to this subject in this session
async function findTeacher(db, courseId, sessionId) {
  const { rows } = await db.query(
    'SELECT staff_id FROM subject_assignment WHERE course_id = $1 AND session_id = $2 AND is_active',
    [courseId, sessionId]
  );
  return rows[0] ? rows[0].staff_id : null;
}

async function getSessionId(db, sessionId) {
  if (sessionId === undefined) {
    const act = await db.query("SELECT session_id FROM academic_session WHERE status = 'Active'");
    return act.rows[0] ? { id: act.rows[0].session_id } : { error: [409, 'There is no Active session. Create or activate one first'] };
  }
  const ses = await db.query('SELECT session_id FROM academic_session WHERE session_id = $1', [sessionId]);
  return ses.rows[0] ? { id: sessionId } : { error: [404, 'Session not found'] };
}

// ---------- POST /api/timetable ----------
export async function createSlot(req, res, next) {
  try {
    const b = req.body || {};
    const errors = [];
    if (!isId(b.courseId)) errors.push('courseId is required (whole number)');
    if (!isId(b.roomId)) errors.push('roomId is required (whole number)');
    if (!Number.isInteger(b.dayOfWeek) || b.dayOfWeek < 1 || b.dayOfWeek > 7) errors.push('dayOfWeek must be 1 (Monday) to 7 (Sunday)');
    if (!Number.isInteger(b.periodNumber) || b.periodNumber < 1 || b.periodNumber > 20) errors.push('periodNumber must be a whole number from 1 to 20');
    if (!isTime(b.startTime)) errors.push('startTime must look like 08:00');
    if (!isTime(b.endTime)) errors.push('endTime must look like 08:45');
    if (isTime(b.startTime) && isTime(b.endTime) && b.endTime <= b.startTime) errors.push('endTime must be after startTime');
    if (b.sessionId !== undefined && !isId(b.sessionId)) errors.push('sessionId must be a whole number');
    if (b.effectiveFrom !== undefined && !isValidDate(b.effectiveFrom)) errors.push('effectiveFrom must be a real date like 2026-04-06');
    if (errors.length) {
      return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    }

    const course = await pool.query('SELECT course_id, darja_id, status FROM course WHERE course_id = $1', [b.courseId]);
    if (!course.rows[0]) return res.status(404).json({ status: 'error', message: 'Subject not found' });
    if (course.rows[0].status !== 'Active') return res.status(409).json({ status: 'error', message: 'This subject is Inactive' });

    const room = await pool.query('SELECT 1 FROM room WHERE room_id = $1', [b.roomId]);
    if (!room.rows[0]) return res.status(404).json({ status: 'error', message: 'Room not found' });

    const ses = await getSessionId(pool, b.sessionId);
    if (ses.error) return res.status(ses.error[0]).json({ status: 'error', message: ses.error[1] });

    const staffId = await findTeacher(pool, b.courseId, ses.id);
    if (!staffId) {
      return res.status(409).json({ status: 'error', message: 'This subject has no teacher in this session. Assign a teacher first' });
    }

    const ins = await pool.query(
      `INSERT INTO timetable
         (session_id, darja_id, course_id, staff_id, room_id, day_of_week, period_number,
          start_time, end_time, effective_from)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, COALESCE($10::date, CURRENT_DATE))
       RETURNING timetable_id`,
      [ses.id, course.rows[0].darja_id, b.courseId, staffId, b.roomId, b.dayOfWeek, b.periodNumber, b.startTime, b.endTime, b.effectiveFrom ?? null]
    );

    const data = await fetchSlot(pool, ins.rows[0].timetable_id);
    await writeAudit({
      action: 'CREATE_TIMETABLE_SLOT',
      entityType: 'timetable',
      entityId: data.id,
      performedBy: req.user.id,
      newValue: { courseId: b.courseId, staffId, roomId: b.roomId, dayOfWeek: b.dayOfWeek, startTime: b.startTime, endTime: b.endTime },
      ip: req.ip,
    });

    res.status(201).json({ status: 'success', message: 'Timetable slot created', data });
  } catch (err) {
    next(err); // a clash comes back as a clear 409 message (see dbErrors.js)
  }
}

// ---------- GET /api/timetable ----------
export async function listSlots(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);

    const ids = {};
    for (const key of ['sessionId', 'darjaId', 'staffId', 'roomId']) {
      ids[key] = null;
      if (req.query[key] !== undefined) {
        ids[key] = parseId(req.query[key]);
        if (!ids[key]) return res.status(400).json({ status: 'error', message: `Invalid ${key}` });
      }
    }
    let day = null;
    if (req.query.dayOfWeek !== undefined) {
      day = Number(req.query.dayOfWeek);
      if (!Number.isInteger(day) || day < 1 || day > 7) {
        return res.status(400).json({ status: 'error', message: 'dayOfWeek must be 1 to 7' });
      }
    }
    let active = true;
    if (req.query.active !== undefined) {
      if (!['true', 'false'].includes(req.query.active)) {
        return res.status(400).json({ status: 'error', message: 'active must be true or false' });
      }
      active = req.query.active === 'true';
    }

    const where = `
      WHERE ($1::int IS NULL OR t.session_id = $1)
        AND ($2::int IS NULL OR t.darja_id = $2)
        AND ($3::int IS NULL OR t.staff_id = $3)
        AND ($4::int IS NULL OR t.room_id = $4)
        AND ($5::int IS NULL OR t.day_of_week = $5)
        AND t.is_active = $6`;
    const params = [ids.sessionId, ids.darjaId, ids.staffId, ids.roomId, day, active];

    const total = await pool.query(`SELECT COUNT(*)::int AS n FROM timetable t ${where}`, params);
    const { rows } = await pool.query(
      `${SELECT_SLOT} ${where} ORDER BY t.day_of_week, t.start_time, d.darja_name, t.timetable_id LIMIT $7 OFFSET $8`,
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

// ---------- PATCH /api/timetable/:id/change ----------
export async function changeSlot(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid timetable id' });

  const b = req.body || {};
  const errors = [];
  if (b.roomId !== undefined && !isId(b.roomId)) errors.push('roomId must be a whole number');
  if (b.dayOfWeek !== undefined && (!Number.isInteger(b.dayOfWeek) || b.dayOfWeek < 1 || b.dayOfWeek > 7)) errors.push('dayOfWeek must be 1 to 7');
  if (b.periodNumber !== undefined && (!Number.isInteger(b.periodNumber) || b.periodNumber < 1 || b.periodNumber > 20)) errors.push('periodNumber must be a whole number from 1 to 20');
  if (b.startTime !== undefined && !isTime(b.startTime)) errors.push('startTime must look like 08:00');
  if (b.endTime !== undefined && !isTime(b.endTime)) errors.push('endTime must look like 08:45');
  if (errors.length) {
    return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const old = await client.query('SELECT * FROM timetable WHERE timetable_id = $1 FOR UPDATE', [id]);
    const o = old.rows[0];
    if (!o) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Timetable slot not found' });
    }
    if (!o.is_active) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'This slot is not active. Change the active slot instead' });
    }

    const n = {
      roomId: b.roomId ?? o.room_id,
      dayOfWeek: b.dayOfWeek ?? o.day_of_week,
      periodNumber: b.periodNumber ?? o.period_number,
      startTime: b.startTime ?? hhmm(o.start_time),
      endTime: b.endTime ?? hhmm(o.end_time),
    };
    if (n.endTime <= n.startTime) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'endTime must be after startTime' });
    }
    const same =
      n.roomId === o.room_id && n.dayOfWeek === o.day_of_week && n.periodNumber === o.period_number &&
      n.startTime === hhmm(o.start_time) && n.endTime === hhmm(o.end_time);
    if (same) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'Nothing is different from the current slot' });
    }

    const room = await client.query('SELECT 1 FROM room WHERE room_id = $1', [n.roomId]);
    if (!room.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Room not found' });
    }
    const staffId = await findTeacher(client, o.course_id, o.session_id);
    if (!staffId) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'This subject has no teacher in this session. Assign a teacher first' });
    }

    await client.query(
      `UPDATE timetable SET is_active = false, effective_to = GREATEST(CURRENT_DATE, effective_from)
        WHERE timetable_id = $1`,
      [id]
    );
    const ins = await client.query(
      `INSERT INTO timetable
         (session_id, darja_id, course_id, staff_id, room_id, day_of_week, period_number, start_time, end_time)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING timetable_id`,
      [o.session_id, o.darja_id, o.course_id, staffId, n.roomId, n.dayOfWeek, n.periodNumber, n.startTime, n.endTime]
    );

    const data = await fetchSlot(client, ins.rows[0].timetable_id);
    await client.query('COMMIT');

    await writeAudit({
      action: 'CHANGE_TIMETABLE_SLOT',
      entityType: 'timetable',
      entityId: data.id,
      performedBy: req.user.id,
      oldValue: { slotId: id, roomId: o.room_id, dayOfWeek: o.day_of_week, startTime: hhmm(o.start_time), endTime: hhmm(o.end_time) },
      newValue: { slotId: data.id, ...n },
      ip: req.ip,
    });

    res.status(201).json({ status: 'success', message: 'Slot changed. The old slot is kept as history', data });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- PATCH /api/timetable/:id/deactivate ----------
export async function deactivateSlot(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid timetable id' });

  const effectiveTo = req.body && req.body.effectiveTo;
  if (effectiveTo !== undefined && !isValidDate(effectiveTo)) {
    return res.status(400).json({ status: 'error', message: 'effectiveTo must be a real date like 2026-09-30' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const old = await client.query('SELECT is_active, effective_from FROM timetable WHERE timetable_id = $1 FOR UPDATE', [id]);
    if (!old.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Timetable slot not found' });
    }
    if (!old.rows[0].is_active) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'This slot is already inactive' });
    }
    if (effectiveTo !== undefined && effectiveTo < old.rows[0].effective_from) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `effectiveTo cannot be before the start date (${old.rows[0].effective_from})` });
    }

    await client.query(
      `UPDATE timetable
          SET is_active = false, effective_to = COALESCE($2::date, GREATEST(CURRENT_DATE, effective_from))
        WHERE timetable_id = $1`,
      [id, effectiveTo ?? null]
    );
    const data = await fetchSlot(client, id);
    await client.query('COMMIT');

    await writeAudit({
      action: 'DEACTIVATE_TIMETABLE_SLOT',
      entityType: 'timetable',
      entityId: id,
      performedBy: req.user.id,
      newValue: { isActive: false, effectiveTo: data.effectiveTo },
      ip: req.ip,
    });

    res.json({ status: 'success', message: 'Slot deactivated (kept as history)', data });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}