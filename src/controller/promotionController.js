import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate } from '../utils/helper.js';

const ACTIONS = { Promote: 'Promoted', Retain: 'Retained', Graduate: 'Graduated' };
const MAX_DECISIONS = 500;
const isId = (n) => Number.isInteger(n) && n > 0 && n <= 2147483647;

async function rollback(client) {
  try {
    await client.query('ROLLBACK');
  } catch {
    /* ignore */
  }
}

// The next darja of the same department (the next higher level_order). null = this is the last darja.
async function nextDarja(db, darjaId) {
  const { rows } = await db.query(
    `SELECT n.darja_id, n.darja_name
       FROM darja d
       JOIN darja n ON n.department_id = d.department_id AND n.level_order > d.level_order
      WHERE d.darja_id = $1
      ORDER BY n.level_order
      LIMIT 1`,
    [darjaId]
  );
  return rows[0] || null;
}

// ---------- GET /api/promotions/candidates?darjaId=&sessionId= ----------
// Students of this darja who are still waiting for a decision (promotion status Pending).
// Shows attendance % and the Annual exam result, and a SUGGESTION. The admin decides.
export async function candidates(req, res, next) {
  try {
    const darjaId = parseId(req.query.darjaId);
    if (!darjaId) return res.status(400).json({ status: 'error', message: 'darjaId is required' });

    let sessionId;
    if (req.query.sessionId !== undefined) {
      sessionId = parseId(req.query.sessionId);
      if (!sessionId) return res.status(400).json({ status: 'error', message: 'Invalid sessionId' });
    } else {
      const a = await pool.query("SELECT session_id FROM academic_session WHERE status = 'Active'");
      if (!a.rows[0]) return res.status(409).json({ status: 'error', message: 'There is no Active session. Send sessionId' });
      sessionId = a.rows[0].session_id;
    }

    const info = await pool.query(
      `SELECT d.darja_name, ses.session_name FROM darja d, academic_session ses WHERE d.darja_id = $1 AND ses.session_id = $2`,
      [darjaId, sessionId]
    );
    if (!info.rows[0]) return res.status(404).json({ status: 'error', message: 'Darja or session not found' });

    const next = await nextDarja(pool, darjaId);

    const { rows } = await pool.query(
      `SELECT e.enrollment_id, s.student_id, s.admission_no, s.full_name, s.status AS student_status,
              att.total AS att_total, att.ok AS att_ok,
              ann.exam_id, ann.exam_title, ann.subjects_total, res.published, res.failed
         FROM student_enrollment e
         JOIN student s ON s.student_id = e.student_id
         LEFT JOIN LATERAL (
              SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE a.status IN ('Present','Late'))::int AS ok
                FROM student_attendance a
                JOIN class_session cs ON cs.class_session_id = a.class_session_id AND cs.status = 'Held'
                JOIN timetable t ON t.timetable_id = cs.timetable_id
               WHERE a.student_id = s.student_id AND t.session_id = e.session_id AND t.darja_id = e.darja_id
         ) att ON true
         LEFT JOIN LATERAL (
              SELECT x.exam_id, x.exam_title, (SELECT COUNT(*)::int FROM exam_subject q WHERE q.exam_id = x.exam_id) AS subjects_total
                FROM examination x
               WHERE x.session_id = e.session_id AND x.darja_id = e.darja_id AND x.exam_type = 'Annual'
               ORDER BY x.start_date DESC LIMIT 1
         ) ann ON true
         LEFT JOIN LATERAL (
              SELECT COUNT(*)::int AS published, COUNT(*) FILTER (WHERE r.marks_obtained < es.passing_marks)::int AS failed
                FROM exam_result r
                JOIN exam_subject es ON es.exam_id = r.exam_id AND es.course_id = r.course_id
               WHERE r.exam_id = ann.exam_id AND r.student_id = s.student_id AND r.result_status = 'Published'
         ) res ON true
        WHERE e.session_id = $1 AND e.darja_id = $2 AND e.status = 'Current' AND e.promotion_status = 'Pending'
        ORDER BY s.admission_no`,
      [sessionId, darjaId]
    );

    const data = rows.map((r) => {
      let annual = null;
      let suggestion = null;
      if (r.exam_id) {
        const complete = r.subjects_total > 0 && r.published === r.subjects_total;
        annual = {
          examTitle: r.exam_title,
          result: complete ? (r.failed === 0 ? 'Pass' : 'Fail') : 'Pending',
        };
        if (complete) suggestion = r.failed === 0 ? (next ? 'Promote' : 'Graduate') : 'Retain';
      }
      return {
        studentId: r.student_id,
        admissionNo: r.admission_no,
        fullName: r.full_name,
        studentStatus: r.student_status,
        attendance: {
          totalClasses: r.att_total,
          percentage: r.att_total === 0 ? null : Math.round((10000 * r.att_ok) / r.att_total) / 100,
        },
        annualExam: annual,
        suggestion,
      };
    });

    res.json({
      status: 'success',
      darja: { id: darjaId, name: info.rows[0].darja_name },
      session: { id: sessionId, name: info.rows[0].session_name },
      nextDarja: next ? { id: next.darja_id, name: next.darja_name } : null,
      data,
    });
  } catch (err) {
    next(err);
  }
}

// ---------- POST /api/promotions/apply ----------
// body: { sessionId, darjaId, targetSessionId, promotionDate (optional),
//         decisions: [ { studentId, action: "Promote" | "Retain" | "Graduate" } ] }
// Promote = next darja in the new session. Retain = same darja again in the new session.
// Graduate = only from the last darja: the student becomes Graduated and an exit record is made.
// All or nothing: if one student has a problem, nobody is changed.
export async function applyPromotions(req, res, next) {
  const b = req.body || {};
  const errors = [];
  if (!isId(b.sessionId)) errors.push('sessionId is required (whole number)');
  if (!isId(b.darjaId)) errors.push('darjaId is required (whole number)');
  if (b.targetSessionId !== undefined && !isId(b.targetSessionId)) errors.push('targetSessionId must be a whole number');
  if (b.promotionDate !== undefined && !isValidDate(b.promotionDate)) errors.push('promotionDate must be a real date like 2027-03-31');
  const dec = b.decisions;
  if (!Array.isArray(dec) || dec.length === 0) errors.push('decisions must be a list with at least one student');
  else if (dec.length > MAX_DECISIONS) errors.push(`decisions can have at most ${MAX_DECISIONS} students`);
  else {
    const seen = new Set();
    dec.forEach((d, i) => {
      if (!d || !isId(d.studentId)) errors.push(`decisions[${i}].studentId must be a whole number`);
      else if (seen.has(d.studentId)) errors.push(`decisions[${i}]: student ${d.studentId} is repeated`);
      else seen.add(d.studentId);
      if (!d || !Object.keys(ACTIONS).includes(d.action)) errors.push(`decisions[${i}].action must be Promote, Retain or Graduate`);
    });
  }
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors: errors.slice(0, 20) });

  const needsTarget = dec.some((d) => d.action !== 'Graduate');
  if (needsTarget && b.targetSessionId === undefined) {
    return res.status(400).json({ status: 'error', message: 'targetSessionId is required when someone is promoted or retained' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const src = await client.query('SELECT session_id, session_name, start_date FROM academic_session WHERE session_id = $1', [b.sessionId]);
    if (!src.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Session not found' });
    }
    const dj = await client.query('SELECT darja_id, darja_name FROM darja WHERE darja_id = $1', [b.darjaId]);
    if (!dj.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Darja not found' });
    }
    let target = null;
    if (needsTarget) {
      const t = await client.query('SELECT session_id, session_name, start_date FROM academic_session WHERE session_id = $1', [b.targetSessionId]);
      target = t.rows[0];
      if (!target) {
        await client.query('ROLLBACK');
        return res.status(404).json({ status: 'error', message: 'Target session not found' });
      }
      if (target.session_id === b.sessionId || target.start_date <= src.rows[0].start_date) {
        await client.query('ROLLBACK');
        return res.status(400).json({ status: 'error', message: 'The target session must be a later session than the current one' });
      }
    }

    const next = await nextDarja(client, b.darjaId);
    const ids = dec.map((d) => d.studentId);
    const cur = await client.query(
      `SELECT e.enrollment_id, e.student_id, s.admission_no, s.status AS student_status
         FROM student_enrollment e JOIN student s ON s.student_id = e.student_id
        WHERE e.session_id = $1 AND e.darja_id = $2 AND e.status = 'Current' AND e.promotion_status = 'Pending'
          AND e.student_id = ANY($3::int[])
        FOR UPDATE OF e`,
      [b.sessionId, b.darjaId, ids]
    );
    const byStudent = new Map(cur.rows.map((r) => [r.student_id, r]));

    const problems = [];
    for (const d of dec) {
      const e = byStudent.get(d.studentId);
      if (!e) {
        problems.push(`Student ${d.studentId}: no pending enrollment in this darja and session`);
        continue;
      }
      if (e.student_status !== 'Active') problems.push(`${e.admission_no}: student is ${e.student_status}. Only Active students can be promoted`);
      if (d.action === 'Promote' && !next) problems.push(`${e.admission_no}: this is the last darja. Use Graduate or Retain`);
      if (d.action === 'Graduate' && next) problems.push(`${e.admission_no}: Graduate is only for the last darja. Use Promote or Retain`);
    }
    if (problems.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'Nothing was changed. Fix these problems and try again', errors: problems.slice(0, 30) });
    }

    const date = b.promotionDate ?? null;
    const done = [];
    for (const d of dec) {
      const e = byStudent.get(d.studentId);
      await client.query(
        `UPDATE student_enrollment
            SET status = 'Completed', promotion_status = $2, promotion_date = COALESCE($3::date, CURRENT_DATE)
          WHERE enrollment_id = $1`,
        [e.enrollment_id, ACTIONS[d.action], date]
      );
      let newEnrollmentId = null;
      if (d.action === 'Promote' || d.action === 'Retain') {
        const darjaForNew = d.action === 'Promote' ? next.darja_id : b.darjaId;
        const remark = d.action === 'Promote'
          ? `Promoted from ${dj.rows[0].darja_name} (${src.rows[0].session_name})`
          : `Retained in ${dj.rows[0].darja_name} (${src.rows[0].session_name})`;
        const ins = await client.query(
          `INSERT INTO student_enrollment (student_id, darja_id, session_id, enrollment_date, remarks)
           VALUES ($1, $2, $3, COALESCE($4::date, CURRENT_DATE), $5) RETURNING enrollment_id`,
          [d.studentId, darjaForNew, target.session_id, date, remark]
        );
        newEnrollmentId = ins.rows[0].enrollment_id;
      } else {
        await client.query("UPDATE student SET status = 'Graduated' WHERE student_id = $1", [d.studentId]);
        await client.query(
          `INSERT INTO exit_record (student_id, exit_date, reason_for_leaving, exit_type, approved_by)
           VALUES ($1, COALESCE($2::date, CURRENT_DATE), $3, 'Graduated', $4)`,
          [d.studentId, date, `Completed ${dj.rows[0].darja_name} (${src.rows[0].session_name})`, req.user.id]
        );
      }
      done.push({ studentId: d.studentId, admissionNo: e.admission_no, action: d.action, newEnrollmentId });
    }
    await client.query('COMMIT');

    const count = (a) => done.filter((x) => x.action === a).length;
    await writeAudit({
      action: 'APPLY_PROMOTIONS', entityType: 'student_enrollment', performedBy: req.user.id,
      newValue: {
        sessionId: b.sessionId, darjaId: b.darjaId, targetSessionId: b.targetSessionId ?? null,
        promoted: count('Promote'), retained: count('Retain'), graduated: count('Graduate'),
        students: done.map((x) => `${x.admissionNo}:${x.action}`),
      },
      ip: req.ip,
    });
    res.status(201).json({
      status: 'success',
      message: `Done. Promoted: ${count('Promote')}, Retained: ${count('Retain')}, Graduated: ${count('Graduate')}`,
      data: { promoted: count('Promote'), retained: count('Retain'), graduated: count('Graduate'), students: done },
    });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}