import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId } from '../utils/helper.js';
import { gradeFor } from '../controller/marksController.js';

async function rollback(client) {
  try {
    await client.query('ROLLBACK');
  } catch {
    /* ignore */
  }
}

const countsText = (rows) => rows.map((r) => `${r.result_status}: ${r.n}`).join(', ');

// ---------- GET /api/results/exams/:examId ----------
// One line per paper: who is the teacher and how many marks are Draft / Submitted / Verified / Published
export async function examOverview(req, res, next) {
  try {
    const examId = parseId(req.params.examId);
    if (!examId) return res.status(400).json({ status: 'error', message: 'Invalid exam id' });
    const ex = await pool.query(
      `SELECT x.exam_id, x.exam_title, x.status, d.darja_name
         FROM examination x JOIN darja d ON d.darja_id = x.darja_id WHERE x.exam_id = $1`,
      [examId]
    );
    if (!ex.rows[0]) return res.status(404).json({ status: 'error', message: 'Exam not found' });

    const { rows } = await pool.query(
      `SELECT es.course_id, c.subject_title, es.staff_id, st.full_name AS teacher_name, es.total_marks, es.passing_marks,
              COUNT(r.result_id)::int AS entered,
              COUNT(r.result_id) FILTER (WHERE r.result_status = 'Draft')::int     AS draft,
              COUNT(r.result_id) FILTER (WHERE r.result_status = 'Submitted')::int AS submitted,
              COUNT(r.result_id) FILTER (WHERE r.result_status = 'Verified')::int  AS verified,
              COUNT(r.result_id) FILTER (WHERE r.result_status = 'Published')::int AS published
         FROM exam_subject es
         JOIN course c ON c.course_id = es.course_id
         JOIN staff st ON st.staff_id = es.staff_id
         LEFT JOIN exam_result r ON r.exam_id = es.exam_id AND r.course_id = es.course_id
        WHERE es.exam_id = $1
        GROUP BY es.course_id, c.subject_title, es.staff_id, st.full_name, es.total_marks, es.passing_marks
        ORDER BY c.subject_title`,
      [examId]
    );
    const e = ex.rows[0];
    res.json({
      status: 'success',
      data: {
        exam: { id: e.exam_id, title: e.exam_title, status: e.status, darja: e.darja_name },
        papers: rows.map((r) => ({
          subject: { id: r.course_id, title: r.subject_title },
          teacher: { id: r.staff_id, fullName: r.teacher_name },
          totalMarks: Number(r.total_marks),
          passingMarks: Number(r.passing_marks),
          marksEntered: r.entered,
          draft: r.draft,
          submitted: r.submitted,
          verified: r.verified,
          published: r.published,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/results/exams/:examId/subjects/:courseId ----------
// All marks of one paper, with the status of each
export async function paperSheet(req, res, next) {
  try {
    const examId = parseId(req.params.examId);
    const courseId = parseId(req.params.courseId);
    if (!examId || !courseId) return res.status(400).json({ status: 'error', message: 'Invalid id' });

    const p = await pool.query(
      `SELECT es.total_marks, es.passing_marks, x.exam_title, c.subject_title, st.full_name AS teacher_name
         FROM exam_subject es
         JOIN examination x ON x.exam_id = es.exam_id
         JOIN course c ON c.course_id = es.course_id
         JOIN staff st ON st.staff_id = es.staff_id
        WHERE es.exam_id = $1 AND es.course_id = $2`,
      [examId, courseId]
    );
    if (!p.rows[0]) return res.status(404).json({ status: 'error', message: 'This subject is not in this exam' });

    const { rows } = await pool.query(
      `SELECT s.student_id, s.admission_no, s.full_name, r.marks_obtained, r.grade, r.result_status,
              r.submitted_at, r.verified_at, r.published_at
         FROM exam_result r JOIN student s ON s.student_id = r.student_id
        WHERE r.exam_id = $1 AND r.course_id = $2
        ORDER BY s.admission_no`,
      [examId, courseId]
    );
    const a = p.rows[0];
    res.json({
      status: 'success',
      data: {
        paper: {
          examTitle: a.exam_title,
          subject: a.subject_title,
          teacher: a.teacher_name,
          totalMarks: Number(a.total_marks),
          passingMarks: Number(a.passing_marks),
        },
        results: rows.map((r) => ({
          studentId: r.student_id,
          admissionNo: r.admission_no,
          fullName: r.full_name,
          marksObtained: Number(r.marks_obtained),
          grade: r.grade,
          resultStatus: r.result_status,
          submittedAt: r.submitted_at,
          verifiedAt: r.verified_at,
          publishedAt: r.published_at,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
}

// Moves ALL marks of one paper from one status to the next. All of them must be in the same starting status.
async function moveStatus(req, res, next, { from, to, setSql, action, okMessage, extra = {} }) {
  const examId = parseId(req.params.examId);
  const courseId = parseId(req.params.courseId);
  if (!examId || !courseId) return res.status(400).json({ status: 'error', message: 'Invalid id' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const lock = await client.query('SELECT 1 FROM exam_subject WHERE exam_id = $1 AND course_id = $2 FOR UPDATE', [examId, courseId]);
    if (!lock.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'This subject is not in this exam' });
    }
    const cnt = await client.query(
      'SELECT result_status, COUNT(*)::int AS n FROM exam_result WHERE exam_id = $1 AND course_id = $2 GROUP BY result_status ORDER BY result_status',
      [examId, courseId]
    );
    if (cnt.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'No marks have been entered for this paper yet' });
    }
    if (!(cnt.rows.length === 1 && cnt.rows[0].result_status === from)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `All marks must be ${from} first. Right now: ${countsText(cnt.rows)}` });
    }
    const upd = await client.query(
      `UPDATE exam_result SET result_status = $3, ${setSql}
        WHERE exam_id = $1 AND course_id = $2 AND result_status = $4`,
      [examId, courseId, to, from, ...(extra.params || [])]
    );
    await client.query('COMMIT');

    await writeAudit({
      action, entityType: 'exam_subject', entityId: `${examId}/${courseId}`, performedBy: req.user.id,
      newValue: { count: upd.rowCount, ...(extra.audit || {}) }, ip: req.ip,
    });
    res.json({ status: 'success', message: okMessage, data: { count: upd.rowCount, status: to } });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- POST /api/results/exams/:examId/subjects/:courseId/verify ----------
export function verifyPaper(req, res, next) {
  return moveStatus(req, res, next, {
    from: 'Submitted',
    to: 'Verified',
    setSql: 'verified_by = $5, verified_at = now()',
    action: 'VERIFY_MARKS',
    okMessage: 'Marks verified',
    extra: { params: [req.user.id] },
  });
}

// ---------- POST /api/results/exams/:examId/subjects/:courseId/publish ----------
export function publishPaper(req, res, next) {
  return moveStatus(req, res, next, {
    from: 'Verified',
    to: 'Published',
    setSql: 'is_published = true, published_at = now()',
    action: 'PUBLISH_MARKS',
    okMessage: 'Marks published. Students can see them now',
  });
}

// ---------- POST /api/results/exams/:examId/subjects/:courseId/send-back   body: { reason } ----------
// Submitted marks go back to the teacher as Draft, so he can fix and submit again.
export function sendBackPaper(req, res, next) {
  const reason = req.body && typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
  if (reason.length < 5 || reason.length > 300) {
    return res.status(400).json({ status: 'error', message: 'reason is required (5 to 300 characters)' });
  }
  return moveStatus(req, res, next, {
    from: 'Submitted',
    to: 'Draft',
    setSql: 'submitted_by = NULL, submitted_at = NULL',
    action: 'SEND_BACK_MARKS',
    okMessage: 'Marks sent back to the teacher as Draft',
    extra: { audit: { reason } },
  });
}

// ---------- PATCH /api/results/exams/:examId/subjects/:courseId/students/:studentId/correct ----------
// body: { marksObtained, reason }   Only for PUBLISHED marks. The old and new marks and the reason are kept in the audit log.
export async function correctPublished(req, res, next) {
  const examId = parseId(req.params.examId);
  const courseId = parseId(req.params.courseId);
  const studentId = parseId(req.params.studentId);
  if (!examId || !courseId || !studentId) return res.status(400).json({ status: 'error', message: 'Invalid id' });

  const b = req.body || {};
  const errors = [];
  const m = b.marksObtained;
  if (typeof m !== 'number' || !Number.isFinite(m) || m < 0 || Math.abs(Math.round(m * 100) - m * 100) > 1e-6) {
    errors.push('marksObtained must be a number, 0 or more (up to 2 decimals)');
  }
  const reason = typeof b.reason === 'string' ? b.reason.trim() : '';
  if (reason.length < 5 || reason.length > 300) errors.push('reason is required (5 to 300 characters)');
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT r.result_id, r.marks_obtained, r.grade, r.result_status, es.total_marks, es.passing_marks
         FROM exam_result r
         JOIN exam_subject es ON es.exam_id = r.exam_id AND es.course_id = r.course_id
        WHERE r.exam_id = $1 AND r.course_id = $2 AND r.student_id = $3
        FOR UPDATE OF r`,
      [examId, courseId, studentId]
    );
    const r = rows[0];
    if (!r) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'No mark found for this student in this paper' });
    }
    if (r.result_status !== 'Published') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Only Published marks need a correction. These marks are ${r.result_status}. Use send-back instead` });
    }
    const total = Number(r.total_marks);
    if (m > total) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `Marks cannot be more than ${total}` });
    }
    if (Number(r.marks_obtained) === m) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'These are already the marks. Nothing to correct' });
    }
    const grade = gradeFor(m, total, Number(r.passing_marks));
    await client.query('UPDATE exam_result SET marks_obtained = $2, grade = $3 WHERE result_id = $1', [r.result_id, m, grade]);
    await client.query('COMMIT');

    await writeAudit({
      action: 'CORRECT_PUBLISHED_RESULT', entityType: 'exam_result', entityId: r.result_id, performedBy: req.user.id,
      oldValue: { marksObtained: Number(r.marks_obtained), grade: r.grade },
      newValue: { marksObtained: m, grade, reason }, ip: req.ip,
    });
    res.json({
      status: 'success',
      message: 'Published marks corrected. The change is recorded in the audit log',
      data: { studentId, from: { marksObtained: Number(r.marks_obtained), grade: r.grade }, to: { marksObtained: m, grade } },
    });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}