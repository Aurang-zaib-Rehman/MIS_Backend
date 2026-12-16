import pool from '../../config/db.js';
import { writeAudit } from '../../audit/audit.js';
import { safeRollback } from '../../utils/dbTransaction.js';
import { parseId, isPositiveIntId } from '../../utils/helper.js';
import {
  STATUSES,
  MAX_RECORDS,
  ROSTER_SQL,
  loadClass,
  formatClass,
  notYours,
  applyThreeLateRule,
} from './attendanceHelpers.js';

// ---------- PUT /api/attendance/sessions/:id ----------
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
      if (!r || !isPositiveIntId(r.studentId)) errors.push(`records[${i}].studentId must be a whole number`);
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
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Class not found' });
    }
    if (notYours(req, cls)) {
      await safeRollback(client);
      return res.status(403).json({ status: 'error', message: 'This class is not assigned to you' });
    }
    if (cls.status === 'Cancelled') {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: 'This class is cancelled' });
    }
    if (!cls.not_in_future) {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: `This class is on ${cls.session_date}. You cannot mark attendance before that day` });
    }
    const firstTime = cls.status === 'Scheduled';
    if (!firstTime && req.user.role === 'teacher' && !cls.window_open) {
      await safeRollback(client);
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
      await safeRollback(client);
      return res.status(400).json({ status: 'error', message: `These students are not in this class: ${bad.join(', ')}` });
    }
    if (firstTime) {
      if (rosterIds.size === 0) {
        await safeRollback(client);
        return res.status(409).json({ status: 'error', message: 'No active students are enrolled in this darja' });
      }
      const sent = new Set(recs.map((r) => r.studentId));
      const missing = roster.rows.filter((r) => !sent.has(r.student_id)).map((r) => r.admission_no);
      if (missing.length) {
        await safeRollback(client);
        return res.status(400).json({
          status: 'error',
          message: `Mark every student the first time. Missing: ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? '...' : ''}`,
        });
      }
    }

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

    const converted = await applyThreeLateRule(
      client,
      id,
      cls,
      changes.filter((c) => c.to === 'Late')
    );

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
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- PATCH /api/attendance/sessions/:id/edit-window ----------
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
