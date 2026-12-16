import { TODAY_PK_SQL as TODAY } from '../../utils/sqlConstants.js';
import { formatHHMM as hhmm } from '../../utils/formatters.js';

export const STATUSES = ['Present', 'Absent', 'Late', 'Leave'];
export const MAX_RECORDS = 500;

export async function loadClass(db, id, lock = false) {
  const { rows } = await db.query(
    `SELECT cs.class_session_id, cs.session_date, cs.status, cs.edit_allowed_until,
            (cs.session_date <= ${TODAY}) AS not_in_future,
            (cs.edit_allowed_until IS NOT NULL AND now() < cs.edit_allowed_until) AS window_open,
            t.staff_id, t.course_id, t.darja_id, t.session_id, t.start_time, t.end_time,
            c.subject_title, d.darja_name
       FROM class_session cs
       JOIN timetable t ON t.timetable_id = cs.timetable_id
       JOIN course c ON c.course_id = t.course_id
       JOIN darja d ON d.darja_id = t.darja_id
      WHERE cs.class_session_id = $1 ${lock ? 'FOR UPDATE OF cs' : ''}`,
    [id]
  );
  return rows[0] || null;
}

export const ROSTER_SQL = `
  WITH ids AS (
    SELECT e.student_id
      FROM student_enrollment e
      JOIN student s ON s.student_id = e.student_id
     WHERE e.status = 'Current' AND e.darja_id = $2 AND e.session_id = $3 AND s.status = 'Active'
    UNION
    SELECT student_id FROM student_attendance WHERE class_session_id = $1
  )
  SELECT s.student_id, s.admission_no, s.full_name,
         a.status, a.is_auto_converted, a.original_status, a.conversion_reason, a.marked_at
    FROM ids
    JOIN student s ON s.student_id = ids.student_id
    LEFT JOIN student_attendance a ON a.student_id = s.student_id AND a.class_session_id = $1
   ORDER BY s.admission_no`;

export const formatRoster = (r) => ({
  studentId: r.student_id,
  admissionNo: r.admission_no,
  fullName: r.full_name,
  status: r.status,
  isAutoConverted: r.is_auto_converted === null ? false : r.is_auto_converted,
  originalStatus: r.original_status,
  conversionReason: r.conversion_reason,
  markedAt: r.marked_at,
});

export const formatClass = (c) => ({
  id: c.class_session_id,
  date: c.session_date,
  status: c.status,
  startTime: hhmm(c.start_time),
  endTime: hhmm(c.end_time),
  darja: { id: c.darja_id, name: c.darja_name },
  subject: { id: c.course_id, title: c.subject_title },
  editAllowedUntil: c.edit_allowed_until,
  editWindowOpen: c.window_open,
});

export function notYours(req, cls) {
  return req.user.role === 'teacher' && cls.staff_id !== req.user.staffId;
}

// 3 Late classes in a row (same subject) -> convert the third one to Absent automatically.
export async function applyThreeLateRule(client, classSessionId, cls, lateChanges) {
  const converted = [];
  for (const ch of lateChanges) {
    const last3 = await client.query(
      `SELECT a.status
         FROM student_attendance a
         JOIN class_session c2 ON c2.class_session_id = a.class_session_id
         JOIN timetable t2 ON t2.timetable_id = c2.timetable_id
        WHERE a.student_id = $1 AND t2.course_id = $2 AND t2.session_id = $3 AND c2.status = 'Held'
          AND (c2.session_date, t2.start_time, c2.class_session_id) <= ($4::date, $5::time, $6::int)
        ORDER BY c2.session_date DESC, t2.start_time DESC, c2.class_session_id DESC
        LIMIT 3`,
      [ch.studentId, cls.course_id, cls.session_id, cls.session_date, cls.start_time, classSessionId]
    );
    if (last3.rows.length === 3 && last3.rows.every((x) => x.status === 'Late')) {
      await client.query(
        `UPDATE student_attendance
            SET status = 'Absent', is_auto_converted = true, original_status = 'Late',
                conversion_reason = $3, marked_by = NULL, marked_at = now()
          WHERE student_id = $1 AND class_session_id = $2`,
        [
          ch.studentId,
          classSessionId,
          `3 Late classes in a row in this subject (ending ${cls.session_date}). Changed to Absent by the system`,
        ]
      );
      converted.push(ch.studentId);
    }
  }
  return converted;
}
