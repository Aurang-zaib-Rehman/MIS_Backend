import pool from '../../config/db.js';
import { parseId } from '../../utils/helper.js';
import { formatHHMM, calcPercent } from '../../utils/formatters.js';

export const DAY_NAMES = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export const SLOT_SQL = `
  SELECT t.timetable_id, t.day_of_week, t.period_number, t.start_time, t.end_time,
         t.darja_id, d.darja_name, t.course_id, c.subject_title,
         t.staff_id, st.full_name AS teacher_name, t.room_id, r.room_name
    FROM timetable t
    JOIN darja d  ON d.darja_id = t.darja_id
    JOIN course c ON c.course_id = t.course_id
    JOIN staff st ON st.staff_id = t.staff_id
    JOIN room r   ON r.room_id = t.room_id`;

// Uses ?sessionId=, or the Active session when it is not sent.
export async function pickSession(req) {
  if (req.query.sessionId !== undefined) {
    const id = parseId(req.query.sessionId);
    if (!id) return { error: [400, 'Invalid sessionId'] };
    const r = await pool.query('SELECT session_id, session_name FROM academic_session WHERE session_id = $1', [id]);
    return r.rows[0]
      ? { id: r.rows[0].session_id, name: r.rows[0].session_name }
      : { error: [404, 'Session not found'] };
  }
  const r = await pool.query("SELECT session_id, session_name FROM academic_session WHERE status = 'Active'");
  return r.rows[0]
    ? { id: r.rows[0].session_id, name: r.rows[0].session_name }
    : { error: [409, 'There is no Active session right now'] };
}

export const sendError = (res, [status, message]) =>
  res.status(status).json({ status: 'error', message });

export const slotFormat = (r) => ({
  id: r.timetable_id,
  dayOfWeek: r.day_of_week,
  dayName: DAY_NAMES[r.day_of_week],
  periodNumber: r.period_number,
  startTime: formatHHMM(r.start_time),
  endTime: formatHHMM(r.end_time),
  darja: { id: r.darja_id, name: r.darja_name },
  subject: { id: r.course_id, title: r.subject_title },
  teacher: { id: r.staff_id, fullName: r.teacher_name },
  room: { id: r.room_id, name: r.room_name },
});

export const attendancePct = (present, late, total) => calcPercent(present + late, total);

export async function currentEnrollment(studentId) {
  const { rows } = await pool.query(
    `SELECT e.enrollment_id, e.darja_id, d.darja_name, e.session_id, ses.session_name, e.enrollment_date, e.promotion_status
       FROM student_enrollment e
       JOIN darja d ON d.darja_id = e.darja_id
       JOIN academic_session ses ON ses.session_id = e.session_id
      WHERE e.student_id = $1 AND e.status = 'Current'`,
    [studentId]
  );
  return rows[0] || null;
}

export const noStudent = (res) =>
  res.status(403).json({ status: 'error', message: 'No student profile is linked to this account' });

export const noEnrollment = (res) =>
  res.status(409).json({ status: 'error', message: 'You have no current enrollment' });

export const noStaff = (res) =>
  res.status(403).json({ status: 'error', message: 'No staff profile is linked to this account' });
