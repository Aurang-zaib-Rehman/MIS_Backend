import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate } from '../utils/helper.js';

const STATUSES = ['Present', 'Absent', 'Late', 'Leave'];
const TODAY = "(now() AT TIME ZONE 'Asia/Karachi')::date";
const MAX_RECORDS = 500;

const hhmm = (t) => (t ? String(t).slice(0, 5) : null);
const isId = (n) => Number.isInteger(n) && n > 0 && n <= 2147483647;

async function rollback(client) {
  try {
    await client.query('ROLLBACK');
  } catch {
    /* ignore */
  }
}

// Loads one class with what we need for the attendance rules
async function loadClass(db, id, lock = false) {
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

// Students of this class: the current students of the darja + anyone who already has a mark
const ROSTER_SQL = `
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

const formatRoster = (r) => ({
  studentId: r.student_id,
  admissionNo: r.admission_no,
  fullName: r.full_name,
  status: r.status,
  isAutoConverted: r.is_auto_converted === null ? false : r.is_auto_converted,
  originalStatus: r.original_status,
  conversionReason: r.conversion_reason,
  markedAt: r.marked_at,
});

const formatClass = (c) => ({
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

// A teacher can only use his own classes
function notYours(req, cls) {
  return req.user.role === 'teacher' && cls.staff_id !== req.user.staffId;
}

// ---------- GET /api/attendance/my-classes?fromDate=&toDate=   (teacher) ----------
// Default is today. Shows the classes of the logged-in teacher so he can pick one to mark.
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
// The student list of one class, with the marks if already taken.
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

// ---------- PUT /api/attendance/sessions/:id ----------
// body: { records: [ { studentId, status: "Present" | "Absent" | "Late" | "Leave" } ] }
// First time: every student of the class must be in the list.
// Later (edit): a teacher can edit only while the admin has opened an edit window. Admin can always edit.
// 3 Late classes in a row (same subject) -> the third one becomes Absent automatically (traceable).
export async function markAttendance(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid class id' });

  const recs = req.body && req.body.records;
  const errors = [];
  if (!Array.isArray(recs) || recs.length === 0) errors.push('records must be a list with at least one student');
  else if (recs.length > MAX_RECORDS) errors.push(`records can have at most ${MAX_RECORDS} students`);
  else {
    const seen = new Set();
    recs.forEach((r, i) => {
      if (!r || !isId(r.studentId)) errors.push(`records[${i}].studentId must be a whole number`);
      else if (seen.has(r.studentId)) errors.push(`records[${i}]: student ${r.studentId} is repeated`);
      else seen.add(r.studentId);
      if (!r || !STATUSES.includes(r.status)) errors.push(`records[${i}].status must be Present, Absent, Late or Leave`);
    });
  }
  if (errors.length) {
    return res.status(400).json({ status: 'error', message: 'Validation failed', errors: errors.slice(0, 20) });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const cls = await loadClass(client, id, true);
    if (!cls) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Class not found' });
    }
    if (notYours(req, cls)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ status: 'error', message: 'This class is not assigned to you' });
    }
    if (cls.status === 'Cancelled') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'This class is cancelled' });
    }
    if (!cls.not_in_future) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `This class is on ${cls.session_date}. You cannot mark attendance before that day` });
    }
    const firstTime = cls.status === 'Scheduled';
    if (!firstTime && req.user.role === 'teacher' && !cls.window_open) {
      await client.query('ROLLBACK');
      return res.status(403).json({
        status: 'error',
        message: 'Attendance is already taken. A teacher can edit it only while the admin has opened an edit window',
      });
    }

    const roster = await client.query(ROSTER_SQL, [id, cls.darja_id, cls.session_id]);
    const rosterIds = new Set(roster.rows.map((r) => r.student_id));
    const old = new Map(roster.rows.map((r) => [r.student_id, r]));

    const bad = recs.filter((r) => !rosterIds.has(r.studentId)).map((r) => r.studentId);
    if (bad.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `These students are not in this class: ${bad.join(', ')}` });
    }
    if (firstTime) {
      if (rosterIds.size === 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({ status: 'error', message: 'No active students are enrolled in this darja' });
      }
      const sent = new Set(recs.map((r) => r.studentId));
      const missing = roster.rows.filter((r) => !sent.has(r.student_id)).map((r) => r.admission_no);
      if (missing.length) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          status: 'error',
          message: `Mark every student the first time. Missing: ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? '...' : ''}`,
        });
      }
    }

    // save the marks (skip the ones that did not change)
    const changes = [];
    let unchanged = 0;
    for (const r of recs) {
      const before = old.get(r.studentId);
      if (before && before.status === r.status) {
        unchanged += 1;
        continue;
      }
      await client.query(
        `INSERT INTO student_attendance (student_id, class_session_id, status, marked_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (student_id, class_session_id) DO UPDATE
            SET status = EXCLUDED.status, marked_by = EXCLUDED.marked_by, marked_at = now(),
                is_auto_converted = false, original_status = NULL, conversion_reason = NULL`,
        [r.studentId, id, r.status, req.user.staffId ?? null]
      );
      changes.push({ studentId: r.studentId, from: before ? before.status : null, to: r.status });
    }

    if (firstTime) {
      await client.query("UPDATE class_session SET status = 'Held' WHERE class_session_id = $1", [id]);
    }

    // 3 Late in a row (same subject) -> Absent
    const converted = [];
    for (const ch of changes.filter((c) => c.to === 'Late')) {
      const last3 = await client.query(
        `SELECT a.status
           FROM student_attendance a
           JOIN class_session c2 ON c2.class_session_id = a.class_session_id
           JOIN timetable t2 ON t2.timetable_id = c2.timetable_id
          WHERE a.student_id = $1 AND t2.course_id = $2 AND t2.session_id = $3 AND c2.status = 'Held'
            AND (c2.session_date, t2.start_time, c2.class_session_id) <= ($4::date, $5::time, $6::int)
          ORDER BY c2.session_date DESC, t2.start_time DESC, c2.class_session_id DESC
          LIMIT 3`,
        [ch.studentId, cls.course_id, cls.session_id, cls.session_date, cls.start_time, id]
      );
      if (last3.rows.length === 3 && last3.rows.every((x) => x.status === 'Late')) {
        await client.query(
          `UPDATE student_attendance
              SET status = 'Absent', is_auto_converted = true, original_status = 'Late',
                  conversion_reason = $3, marked_by = NULL, marked_at = now()
            WHERE student_id = $1 AND class_session_id = $2`,
          [ch.studentId, id, `3 Late classes in a row in this subject (ending ${cls.session_date}). Changed to Absent by the system`]
        );
        converted.push(ch.studentId);
      }
    }

    await client.query('COMMIT');

    await writeAudit({
      action: firstTime ? 'MARK_ATTENDANCE' : 'EDIT_ATTENDANCE',
      entityType: 'class_session',
      entityId: id,
      performedBy: req.user.id,
      newValue: { changes, autoConvertedToAbsent: converted },
      ip: req.ip,
    });

    const admNo = new Map(roster.rows.map((r) => [r.student_id, r.admission_no]));
    res.status(firstTime ? 201 : 200).json({
      status: 'success',
      message: firstTime ? 'Attendance saved. The class is now Held' : 'Attendance updated',
      data: {
        classId: id,
        saved: changes.length,
        unchanged,
        autoConvertedToAbsent: converted.map((sid) => ({ studentId: sid, admissionNo: admNo.get(sid) })),
      },
    });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- PATCH /api/attendance/sessions/:id/edit-window   (admin) ----------
// body: { until: "2026-12-10T23:59:00+05:00" }   or   { until: null } to close the window
export async function setEditWindow(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid class id' });

    const until = req.body ? req.body.until : undefined;
    let value = null;
    if (until === undefined) {
      return res.status(400).json({ status: 'error', message: 'until is required (a date-time, or null to close the window)' });
    }
    if (until !== null) {
      const ok =
        typeof until === 'string' &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/.test(until) &&
        !Number.isNaN(Date.parse(until));
      if (!ok) {
        return res.status(400).json({ status: 'error', message: 'until must look like 2026-12-10T23:59:00+05:00' });
      }
      if (Date.parse(until) <= Date.now()) {
        return res.status(400).json({ status: 'error', message: 'until must be in the future' });
      }
      value = until;
    }

    const cls = await loadClass(pool, id);
    if (!cls) return res.status(404).json({ status: 'error', message: 'Class not found' });
    if (cls.status === 'Cancelled') return res.status(409).json({ status: 'error', message: 'This class is cancelled' });

    await pool.query('UPDATE class_session SET edit_allowed_until = $2 WHERE class_session_id = $1', [id, value]);

    await writeAudit({
      action: 'SET_ATTENDANCE_EDIT_WINDOW',
      entityType: 'class_session',
      entityId: id,
      performedBy: req.user.id,
      oldValue: { editAllowedUntil: cls.edit_allowed_until },
      newValue: { editAllowedUntil: value },
      ip: req.ip,
    });

    const after = await loadClass(pool, id);
    res.json({
      status: 'success',
      message: value ? 'Edit window opened' : 'Edit window closed',
      data: formatClass(after),
    });
  } catch (err) {
    next(err);
  }
}   