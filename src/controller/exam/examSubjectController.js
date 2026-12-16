import pool from '../../config/db.js';
import { writeAudit } from '../../audit/audit.js';
import { parseId, isPositiveIntId, isValidDate } from '../../utils/helper.js';
import { fetchExam, fetchSubjects, isExamMarks } from './examHelpers.js';

// ---------- POST /api/exams/:id/subjects ----------
export async function addExamSubject(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid exam id' });
    const b = req.body || {};
    const errors = [];
    if (!isPositiveIntId(b.courseId)) errors.push('courseId is required (whole number)');
    if (!isExamMarks(b.totalMarks, 0, true)) errors.push('totalMarks must be a number above 0 (up to 2 decimals)');
    const passing = b.passingMarks === undefined ? 0 : b.passingMarks;
    if (!isExamMarks(passing, 0)) errors.push('passingMarks must be a number, 0 or more (up to 2 decimals)');
    else if (typeof b.totalMarks === 'number' && passing > b.totalMarks) errors.push('passingMarks cannot be more than totalMarks');
    if (b.examDate !== undefined && b.examDate !== null && !isValidDate(b.examDate)) errors.push('examDate must be a real date like 2026-09-02');
    if (b.staffId !== undefined && !isPositiveIntId(b.staffId)) errors.push('staffId must be a whole number');
    if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });

    const ex = await pool.query('SELECT exam_id, darja_id, session_id, start_date, end_date, status FROM examination WHERE exam_id = $1', [id]);
    const e = ex.rows[0];
    if (!e) return res.status(404).json({ status: 'error', message: 'Exam not found' });
    if (e.status === 'Completed') return res.status(409).json({ status: 'error', message: 'This exam is Completed' });

    const co = await pool.query('SELECT darja_id, status FROM course WHERE course_id = $1', [b.courseId]);
    if (!co.rows[0]) return res.status(404).json({ status: 'error', message: 'Subject not found' });
    if (co.rows[0].darja_id !== e.darja_id) return res.status(400).json({ status: 'error', message: 'This subject belongs to a different darja than the exam' });
    if (co.rows[0].status !== 'Active') return res.status(409).json({ status: 'error', message: 'This subject is Inactive' });

    if (b.examDate && (b.examDate < e.start_date || b.examDate > e.end_date)) {
      return res.status(400).json({ status: 'error', message: `examDate must be inside the exam dates (${e.start_date} to ${e.end_date})` });
    }

    let staffId = b.staffId;
    if (staffId === undefined) {
      const a = await pool.query(
        'SELECT staff_id FROM subject_assignment WHERE course_id = $1 AND session_id = $2 AND is_active',
        [b.courseId, e.session_id]
      );
      if (!a.rows[0]) return res.status(409).json({ status: 'error', message: 'This subject has no assigned teacher. Assign one first, or send staffId' });
      staffId = a.rows[0].staff_id;
    } else {
      const st = await pool.query('SELECT status FROM staff WHERE staff_id = $1', [staffId]);
      if (!st.rows[0]) return res.status(404).json({ status: 'error', message: 'Teacher not found' });
      if (st.rows[0].status !== 'Active') return res.status(409).json({ status: 'error', message: 'This staff member is not Active' });
    }

    await pool.query(
      `INSERT INTO exam_subject (exam_id, course_id, staff_id, exam_date, total_marks, passing_marks)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, b.courseId, staffId, b.examDate ?? null, b.totalMarks, passing]
    );
    await writeAudit({
      action: 'ADD_EXAM_SUBJECT', entityType: 'examination', entityId: id, performedBy: req.user.id,
      newValue: { courseId: b.courseId, staffId, totalMarks: b.totalMarks, passingMarks: passing, examDate: b.examDate ?? null }, ip: req.ip,
    });
    res.status(201).json({ status: 'success', message: 'Subject added to the exam', data: { ...(await fetchExam(pool, id)), subjects: await fetchSubjects(pool, id) } });
  } catch (err) {
    next(err);
  }
}

// ---------- PUT /api/exams/:id/subjects/:courseId ----------
export async function updateExamSubject(req, res, next) {
  try {
    const id = parseId(req.params.id);
    const courseId = parseId(req.params.courseId);
    if (!id || !courseId) return res.status(400).json({ status: 'error', message: 'Invalid id' });
    const b = req.body || {};

    const cur = await pool.query(
      `SELECT es.*, x.start_date, x.end_date, x.status AS exam_status,
              (SELECT COUNT(*)::int FROM exam_result r WHERE r.exam_id = es.exam_id AND r.course_id = es.course_id) AS result_count
         FROM exam_subject es JOIN examination x ON x.exam_id = es.exam_id
        WHERE es.exam_id = $1 AND es.course_id = $2`,
      [id, courseId]
    );
    const o = cur.rows[0];
    if (!o) return res.status(404).json({ status: 'error', message: 'This subject is not in this exam' });
    if (o.exam_status === 'Completed') return res.status(409).json({ status: 'error', message: 'This exam is Completed' });

    const errors = [];
    const sets = {};
    if (b.totalMarks !== undefined) {
      if (!isExamMarks(b.totalMarks, 0, true)) errors.push('totalMarks must be a number above 0 (up to 2 decimals)');
      else sets.total_marks = b.totalMarks;
    }
    if (b.passingMarks !== undefined) {
      if (!isExamMarks(b.passingMarks, 0)) errors.push('passingMarks must be a number, 0 or more (up to 2 decimals)');
      else sets.passing_marks = b.passingMarks;
    }
    if (b.examDate !== undefined) {
      if (b.examDate !== null && !isValidDate(b.examDate)) errors.push('examDate must be a real date like 2026-09-02');
      else if (b.examDate && (b.examDate < o.start_date || b.examDate > o.end_date)) {
        errors.push(`examDate must be inside the exam dates (${o.start_date} to ${o.end_date})`);
      } else sets.exam_date = b.examDate;
    }
    if (b.staffId !== undefined) {
      if (!isPositiveIntId(b.staffId)) errors.push('staffId must be a whole number');
      else sets.staff_id = b.staffId;
    }
    if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    if (Object.keys(sets).length === 0) return res.status(400).json({ status: 'error', message: 'Send at least one field to change' });

    const total = sets.total_marks ?? Number(o.total_marks);
    const passing = sets.passing_marks ?? Number(o.passing_marks);
    if (passing > total) return res.status(400).json({ status: 'error', message: 'passingMarks cannot be more than totalMarks' });
    if (o.result_count > 0 && ('total_marks' in sets || 'passing_marks' in sets)) {
      return res.status(409).json({ status: 'error', message: 'Marks are already entered for this subject. totalMarks and passingMarks cannot be changed now' });
    }
    if (sets.staff_id) {
      const st = await pool.query('SELECT status FROM staff WHERE staff_id = $1', [sets.staff_id]);
      if (!st.rows[0]) return res.status(404).json({ status: 'error', message: 'Teacher not found' });
      if (st.rows[0].status !== 'Active') return res.status(409).json({ status: 'error', message: 'This staff member is not Active' });
    }

    const keys = Object.keys(sets);
    await pool.query(
      `UPDATE exam_subject SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(', ')} WHERE exam_id = $1 AND course_id = $2`,
      [id, courseId, ...keys.map((k) => sets[k])]
    );
    await writeAudit({
      action: 'UPDATE_EXAM_SUBJECT', entityType: 'examination', entityId: id, performedBy: req.user.id,
      oldValue: { courseId, staffId: o.staff_id, totalMarks: Number(o.total_marks), passingMarks: Number(o.passing_marks), examDate: o.exam_date },
      newValue: { courseId, ...sets }, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Exam subject updated', data: { ...(await fetchExam(pool, id)), subjects: await fetchSubjects(pool, id) } });
  } catch (err) {
    next(err);
  }
}

// ---------- DELETE /api/exams/:id/subjects/:courseId ----------
export async function removeExamSubject(req, res, next) {
  try {
    const id = parseId(req.params.id);
    const courseId = parseId(req.params.courseId);
    if (!id || !courseId) return res.status(400).json({ status: 'error', message: 'Invalid id' });

    const cur = await pool.query(
      `SELECT x.status,
              (SELECT COUNT(*)::int FROM exam_result r WHERE r.exam_id = es.exam_id AND r.course_id = es.course_id) AS result_count
         FROM exam_subject es JOIN examination x ON x.exam_id = es.exam_id
        WHERE es.exam_id = $1 AND es.course_id = $2`,
      [id, courseId]
    );
    if (!cur.rows[0]) return res.status(404).json({ status: 'error', message: 'This subject is not in this exam' });
    if (cur.rows[0].status !== 'Scheduled') {
      return res.status(409).json({ status: 'error', message: `Subjects can be removed only while the exam is Scheduled. It is ${cur.rows[0].status}` });
    }
    if (cur.rows[0].result_count > 0) return res.status(409).json({ status: 'error', message: 'Marks are already entered for this subject. It cannot be removed' });

    await pool.query('DELETE FROM exam_subject WHERE exam_id = $1 AND course_id = $2', [id, courseId]);
    await writeAudit({
      action: 'REMOVE_EXAM_SUBJECT', entityType: 'examination', entityId: id, performedBy: req.user.id,
      oldValue: { courseId }, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Subject removed from the exam', data: { ...(await fetchExam(pool, id)), subjects: await fetchSubjects(pool, id) } });
  } catch (err) {
    next(err);
  }
}
