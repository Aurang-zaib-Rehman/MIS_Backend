import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId } from '../utils/helper.js';

const MAX_RECORDS = 500;
const isId = (n) => Number.isInteger(n) && n > 0 && n <= 2147483647;

// Grade rule (change it here if your madrassa uses another scale):
// below passing marks = F, otherwise by percentage: 90+ A+, 80+ A, 70+ B, 60+ C, else D
export function gradeFor(marks, total, passing) {
  if (marks < passing) return 'F';
  const p = (marks / total) * 100;
  if (p >= 90) return 'A+';
  if (p >= 80) return 'A';
  if (p >= 70) return 'B';
  if (p >= 60) return 'C';
  return 'D';
}

function isMarks(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 9999.99) return false;
  return Math.abs(Math.round(n * 100) - n * 100) < 1e-6;
}

async function rollback(client) {
  try {
    await client.query('ROLLBACK');
  } catch {
    /* ignore */
  }
}

// Loads the exam subject. For a teacher, it must be his own.
async function loadExamSubject(db, examId, courseId, lock = false) {
  const { rows } = await db.query(
    `SELECT es.exam_subject_id, es.exam_id, es.course_id, es.staff_id, es.exam_date, es.total_marks, es.passing_marks,
            x.exam_title, x.status AS exam_status, x.darja_id, x.session_id, d.darja_name, c.subject_title
       FROM exam_subject es
       JOIN examination x ON x.exam_id = es.exam_id
       JOIN darja d ON d.darja_id = x.darja_id
       JOIN course c ON c.course_id = es.course_id
      WHERE es.exam_id = $1 AND es.course_id = $2 ${lock ? 'FOR UPDATE OF es' : ''}`,
    [examId, courseId]
  );
  return rows[0] || null;
}

// Students of this paper: current students of the darja + anyone who already has a mark
const SHEET_SQL = `
  WITH ids AS (
    SELECT e.student_id
      FROM student_enrollment e JOIN student s ON s.student_id = e.student_id
     WHERE e.status = 'Current' AND e.darja_id = $3 AND e.session_id = $4 AND s.status = 'Active'
    UNION
    SELECT student_id FROM exam_result WHERE exam_id = $1 AND course_id = $2
  )
  SELECT s.student_id, s.admission_no, s.full_name,
         r.marks_obtained, r.grade, r.result_status
    FROM ids
    JOIN student s ON s.student_id = ids.student_id
    LEFT JOIN exam_result r ON r.student_id = s.student_id AND r.exam_id = $1 AND r.course_id = $2
   ORDER BY s.admission_no`;

const formatPaper = (p) => ({
  examId: p.exam_id,
  examTitle: p.exam_title,
  examStatus: p.exam_status,
  darja: { id: p.darja_id, name: p.darja_name },
  subject: { id: p.course_id, title: p.subject_title },
  examDate: p.exam_date,
  totalMarks: Number(p.total_marks),
  passingMarks: Number(p.passing_marks),
});

function mineOr403(req, res, p) {
  if (!p) {
    res.status(404).json({ status: 'error', message: 'This subject is not in this exam' });
    return false;
  }
  if (p.staff_id !== req.user.staffId) {
    res.status(403).json({ status: 'error', message: 'This exam subject is not assigned to you' });
    return false;
  }
  return true;
}

// ---------- GET /api/marks/my-exams ----------
export async function myExams(req, res, next) {
  try {
    if (!req.user.staffId) return res.status(403).json({ status: 'error', message: 'No staff profile is linked to this account' });
    const { rows } = await pool.query(
      `SELECT es.exam_id, es.course_id, x.exam_title, x.status AS exam_status, x.start_date, x.end_date, x.darja_id, d.darja_name,
              c.subject_title, es.exam_date, es.total_marks, es.passing_marks,
              (SELECT COUNT(*)::int FROM student_enrollment e JOIN student s ON s.student_id = e.student_id
                WHERE e.status = 'Current' AND e.darja_id = x.darja_id AND e.session_id = x.session_id AND s.status = 'Active') AS roster_size,
              (SELECT COUNT(*)::int FROM exam_result r WHERE r.exam_id = es.exam_id AND r.course_id = es.course_id) AS entered,
              (SELECT COUNT(*)::int FROM exam_result r WHERE r.exam_id = es.exam_id AND r.course_id = es.course_id AND r.result_status = 'Draft') AS draft,
              (SELECT COUNT(*)::int FROM exam_result r WHERE r.exam_id = es.exam_id AND r.course_id = es.course_id AND r.result_status = 'Submitted') AS submitted
         FROM exam_subject es
         JOIN examination x ON x.exam_id = es.exam_id
         JOIN darja d ON d.darja_id = x.darja_id
         JOIN course c ON c.course_id = es.course_id
        WHERE es.staff_id = $1
        ORDER BY x.start_date DESC, c.subject_title`,
      [req.user.staffId]
    );
    res.json({
      status: 'success',
      data: rows.map((r) => ({
        examId: r.exam_id,
        examTitle: r.exam_title,
        examStatus: r.exam_status,
        darja: { id: r.darja_id, name: r.darja_name },
        subject: { id: r.course_id, title: r.subject_title },
        examDate: r.exam_date,
        totalMarks: Number(r.total_marks),
        passingMarks: Number(r.passing_marks),
        students: r.roster_size,
        marksEntered: r.entered,
        draft: r.draft,
        submitted: r.submitted,
      })),
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/marks/exams/:examId/subjects/:courseId ----------
export async function getSheet(req, res, next) {
  try {
    const examId = parseId(req.params.examId);
    const courseId = parseId(req.params.courseId);
    if (!examId || !courseId) return res.status(400).json({ status: 'error', message: 'Invalid id' });
    const p = await loadExamSubject(pool, examId, courseId);
    if (!mineOr403(req, res, p)) return;

    const { rows } = await pool.query(SHEET_SQL, [examId, courseId, p.darja_id, p.session_id]);
    res.json({
      status: 'success',
      data: {
        paper: formatPaper(p),
        students: rows.map((r) => ({
          studentId: r.student_id,
          admissionNo: r.admission_no,
          fullName: r.full_name,
          marksObtained: r.marks_obtained === null ? null : Number(r.marks_obtained),
          grade: r.grade,
          resultStatus: r.result_status,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- PUT /api/marks/exams/:examId/subjects/:courseId ----------
// body: { records: [ { studentId, marksObtained } ] }   saves as Draft. You can save a few now and the rest later.
// An absent student gets 0.
export async function saveMarks(req, res, next) {
  const examId = parseId(req.params.examId);
  const courseId = parseId(req.params.courseId);
  if (!examId || !courseId) return res.status(400).json({ status: 'error', message: 'Invalid id' });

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
      if (!r || !isMarks(r.marksObtained)) errors.push(`records[${i}].marksObtained must be a number, 0 or more (up to 2 decimals)`);
    });
  }
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors: errors.slice(0, 20) });
  if (!req.user.staffId) return res.status(403).json({ status: 'error', message: 'No staff profile is linked to this account' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const p = await loadExamSubject(client, examId, courseId, true);
    if (!mineOr403(req, res, p)) return void (await client.query('ROLLBACK'));
    if (p.exam_status !== 'Ongoing') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Marks can be entered only while the exam is Ongoing. It is ${p.exam_status}` });
    }

    const total = Number(p.total_marks);
    const passing = Number(p.passing_marks);
    const tooBig = recs.filter((r) => r.marksObtained > total).map((r) => r.studentId);
    if (tooBig.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `Marks cannot be more than ${total}. Check students: ${tooBig.join(', ')}` });
    }

    const sheet = await client.query(SHEET_SQL, [examId, courseId, p.darja_id, p.session_id]);
    const byId = new Map(sheet.rows.map((r) => [r.student_id, r]));
    const bad = recs.filter((r) => !byId.has(r.studentId)).map((r) => r.studentId);
    if (bad.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `These students are not in this class: ${bad.join(', ')}` });
    }
    const locked = recs.filter((r) => byId.get(r.studentId).result_status && byId.get(r.studentId).result_status !== 'Draft');
    if (locked.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        status: 'error',
        message: `These marks are already ${byId.get(locked[0].studentId).result_status} and cannot be changed: ${locked.map((r) => byId.get(r.studentId).admission_no).join(', ')}`,
      });
    }

    const changes = [];
    let unchanged = 0;
    for (const r of recs) {
      const before = byId.get(r.studentId);
      if (before.marks_obtained !== null && Number(before.marks_obtained) === r.marksObtained) {
        unchanged += 1;
        continue;
      }
      await client.query(
        `INSERT INTO exam_result (student_id, exam_id, course_id, marks_obtained, total_marks, grade)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (student_id, exam_id, course_id) DO UPDATE
            SET marks_obtained = EXCLUDED.marks_obtained, grade = EXCLUDED.grade
          WHERE exam_result.result_status = 'Draft'`,
        [r.studentId, examId, courseId, r.marksObtained, total, gradeFor(r.marksObtained, total, passing)]
      );
      changes.push({ studentId: r.studentId, from: before.marks_obtained === null ? null : Number(before.marks_obtained), to: r.marksObtained });
    }
    await client.query('COMMIT');

    await writeAudit({
      action: 'SAVE_DRAFT_MARKS', entityType: 'exam_subject', entityId: `${examId}/${courseId}`, performedBy: req.user.id,
      newValue: { changes }, ip: req.ip,
    });
    const entered = await pool.query('SELECT COUNT(*)::int AS n FROM exam_result WHERE exam_id = $1 AND course_id = $2', [examId, courseId]);
    res.json({
      status: 'success',
      message: 'Marks saved as Draft',
      data: { saved: changes.length, unchanged, marksEntered: entered.rows[0].n, students: sheet.rows.length },
    });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- POST /api/marks/exams/:examId/subjects/:courseId/submit ----------
// Every student must have marks. All Draft marks become Submitted (the teacher cannot change them after this).
export async function submitMarks(req, res, next) {
  const examId = parseId(req.params.examId);
  const courseId = parseId(req.params.courseId);
  if (!examId || !courseId) return res.status(400).json({ status: 'error', message: 'Invalid id' });
  if (!req.user.staffId) return res.status(403).json({ status: 'error', message: 'No staff profile is linked to this account' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const p = await loadExamSubject(client, examId, courseId, true);
    if (!mineOr403(req, res, p)) return void (await client.query('ROLLBACK'));
    if (p.exam_status !== 'Ongoing') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Marks can be submitted only while the exam is Ongoing. It is ${p.exam_status}` });
    }

    const sheet = await client.query(SHEET_SQL, [examId, courseId, p.darja_id, p.session_id]);
    if (sheet.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'No active students are enrolled in this darja' });
    }
    const missing = sheet.rows.filter((r) => r.result_status === null).map((r) => r.admission_no);
    if (missing.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        status: 'error',
        message: `Enter marks for every student before submitting. Missing: ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? '...' : ''}`,
      });
    }
    const upd = await client.query(
      `UPDATE exam_result SET result_status = 'Submitted', submitted_by = $3, submitted_at = now()
        WHERE exam_id = $1 AND course_id = $2 AND result_status = 'Draft'`,
      [examId, courseId, req.user.staffId]
    );
    if (upd.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'These marks are already submitted' });
    }
    await client.query('COMMIT');

    await writeAudit({
      action: 'SUBMIT_MARKS', entityType: 'exam_subject', entityId: `${examId}/${courseId}`, performedBy: req.user.id,
      newValue: { submitted: upd.rowCount }, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Marks submitted to the admin', data: { submitted: upd.rowCount } });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}