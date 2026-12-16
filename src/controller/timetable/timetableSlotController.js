import pool from '../../config/db.js';
import { writeAudit } from '../../audit/audit.js';
import { parseId, isPositiveIntId, isValidDate, getPagination } from '../../utils/helper.js';
import {
  SELECT_SLOT,
  isTime,
  formatSlot,
  fetchSlot,
  findTeacher,
  getSessionId,
} from './timetableHelpers.js';

// ---------- POST /api/timetable ----------
export async function createSlot(req, res, next) {
  try {
    const b = req.body || {};
    const errors = [];
    if (!isPositiveIntId(b.courseId)) errors.push('courseId is required (whole number)');
    if (!isPositiveIntId(b.roomId)) errors.push('roomId is required (whole number)');
    if (!Number.isInteger(b.dayOfWeek) || b.dayOfWeek < 1 || b.dayOfWeek > 7) errors.push('dayOfWeek must be 1 (Monday) to 7 (Sunday)');
    if (!Number.isInteger(b.periodNumber) || b.periodNumber < 1 || b.periodNumber > 20) errors.push('periodNumber must be a whole number from 1 to 20');
    if (!isTime(b.startTime)) errors.push('startTime must look like 08:00');
    if (!isTime(b.endTime)) errors.push('endTime must look like 08:45');
    if (isTime(b.startTime) && isTime(b.endTime) && b.endTime <= b.startTime) errors.push('endTime must be after startTime');
    if (b.sessionId !== undefined && !isPositiveIntId(b.sessionId)) errors.push('sessionId must be a whole number');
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
    next(err);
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
      data: rows.map(formatSlot),
      pagination: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}
