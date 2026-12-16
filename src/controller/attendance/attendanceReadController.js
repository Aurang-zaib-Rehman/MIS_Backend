import pool from '../../config/db.js';
import { parseId, isValidDate } from '../../utils/helper.js';
import { TODAY_PK_SQL as TODAY } from '../../utils/sqlConstants.js';
import { formatHHMM as hhmm } from '../../utils/formatters.js';
import {
  ROSTER_SQL,
  loadClass,
  formatRoster,
  formatClass,
  notYours,
} from './attendanceHelpers.js';

// ---------- GET /api/attendance/my-classes?fromDate=&toDate= ----------
export async function myClasses(req, res, next) {
  try {
    for (const key of ['fromDate', 'toDate']) {
      if (req.query[key] !== undefined && !isValidDate(req.query[key])) {
        return res.status(400).json({ status: 'error', message: `${key} must be a real date like 2026-04-06` });
      }
    }
    if (!req.user.staffId) {
      return res.status(403).json({ status: 'error', message: 'No staff profile is linked to this account' });
    }
    const { rows } = await pool.query(
      `SELECT cs.class_session_id, cs.session_date, cs.status, cs.edit_allowed_until,
              (cs.edit_allowed_until IS NOT NULL AND now() < cs.edit_allowed_until) AS window_open,
              t.start_time, t.end_time, t.darja_id, d.darja_name, t.course_id, c.subject_title, r.room_name
         FROM class_session cs
         JOIN timetable t ON t.timetable_id = cs.timetable_id
         JOIN darja d ON d.darja_id = t.darja_id
         JOIN course c ON c.course_id = t.course_id
         JOIN room r ON r.room_id = t.room_id
        WHERE t.staff_id = $1
          AND cs.session_date >= COALESCE($2::date, ${TODAY})
          AND cs.session_date <= COALESCE($3::date, $2::date, ${TODAY})
        ORDER BY cs.session_date, t.start_time
        LIMIT 200`,
      [req.user.staffId, req.query.fromDate ?? null, req.query.toDate ?? null]
    );
    res.json({
      status: 'success',
      data: rows.map((r) => ({
        id: r.class_session_id,
        date: r.session_date,
        status: r.status,
        startTime: hhmm(r.start_time),
        endTime: hhmm(r.end_time),
        darja: { id: r.darja_id, name: r.darja_name },
        subject: { id: r.course_id, title: r.subject_title },
        room: r.room_name,
        editWindowOpen: r.window_open,
      })),
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/attendance/sessions/:id ----------
export async function getRoster(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid class id' });

    const cls = await loadClass(pool, id);
    if (!cls) return res.status(404).json({ status: 'error', message: 'Class not found' });
    if (notYours(req, cls)) return res.status(403).json({ status: 'error', message: 'This class is not assigned to you' });

    const { rows } = await pool.query(ROSTER_SQL, [id, cls.darja_id, cls.session_id]);
    res.json({ status: 'success', data: { class: formatClass(cls), students: rows.map(formatRoster) } });
  } catch (err) {
    next(err);
  }
}
