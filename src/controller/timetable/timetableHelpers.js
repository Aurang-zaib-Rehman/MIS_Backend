import { formatHHMM } from '../../utils/formatters.js';

export const DAY_NAMES = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export const SELECT_SLOT = `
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

export const isTime = (s) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);

export const formatSlot = (r) => ({
  id: r.timetable_id,
  session: { id: r.session_id, name: r.session_name },
  darja: { id: r.darja_id, name: r.darja_name },
  subject: { id: r.course_id, title: r.subject_title },
  teacher: { id: r.staff_id, fullName: r.teacher_name },
  room: { id: r.room_id, name: r.room_name },
  dayOfWeek: r.day_of_week,
  dayName: DAY_NAMES[r.day_of_week],
  periodNumber: r.period_number,
  startTime: formatHHMM(r.start_time),
  endTime: formatHHMM(r.end_time),
  effectiveFrom: r.effective_from,
  effectiveTo: r.effective_to,
  isActive: r.is_active,
});

export async function fetchSlot(db, id) {
  const { rows } = await db.query(`${SELECT_SLOT} WHERE t.timetable_id = $1`, [id]);
  return rows[0] ? formatSlot(rows[0]) : null;
}

export async function findTeacher(db, courseId, sessionId) {
  const { rows } = await db.query(
    'SELECT staff_id FROM subject_assignment WHERE course_id = $1 AND session_id = $2 AND is_active',
    [courseId, sessionId]
  );
  return rows[0] ? rows[0].staff_id : null;
}

export async function getSessionId(db, sessionId) {
  if (sessionId === undefined) {
    const act = await db.query("SELECT session_id FROM academic_session WHERE status = 'Active'");
    return act.rows[0]
      ? { id: act.rows[0].session_id }
      : { error: [409, 'There is no Active session. Create or activate one first'] };
  }
  const ses = await db.query('SELECT session_id FROM academic_session WHERE session_id = $1', [sessionId]);
  return ses.rows[0] ? { id: sessionId } : { error: [404, 'Session not found'] };
}
