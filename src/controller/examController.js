import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate, getPagination } from '../utils/helper.js';

const EXAM_TYPES = ['Term', 'Annual'];
const STATUS_ORDER = ['Scheduled', 'Ongoing', 'Completed'];
const isId = (n) => Number.isInteger(n) && n > 0 && n <= 2147483647;

const SELECT_EXAM = `
  SELECT x.exam_id, x.exam_title, x.exam_type, x.start_date, x.end_date, x.status,
         x.session_id, ses.session_name, x.darja_id, d.darja_name,
         (SELECT COUNT(*)::int FROM exam_subject es WHERE es.exam_id = x.exam_id) AS subject_count
    FROM examination x
    JOIN academic_session ses ON ses.session_id = x.session_id
    JOIN darja d ON d.darja_id = x.darja_id`;

const formatExam = (r) => ({
  id: r.exam_id,
  title: r.exam_title,
  type: r.exam_type,
  startDate: r.start_date,
  endDate: r.end_date,
  status: r.status,
  session: { id: r.session_id, name: r.session_name },
  darja: { id: r.darja_id, name: r.darja_name },
  subjectCount: r.subject_count,
});

const SELECT_SUBJECTS = `
  SELECT es.exam_subject_id, es.course_id, c.subject_title, es.staff_id, st.full_name AS teacher_name,
         es.exam_date, es.total_marks, es.passing_marks,
         (SELECT COUNT(*)::int FROM exam_result r WHERE r.exam_id = es.exam_id AND r.course_id = es.course_id) AS result_count
    FROM exam_subject es
    JOIN course c ON c.course_id = es.course_id
    JOIN staff st ON st.staff_id = es.staff_id`;

const formatSubject = (r) => ({
  id: r.exam_subject_id,
  subject: { id: r.course_id, title: r.subject_title },
  teacher: { id: r.staff_id, fullName: r.teacher_name },
  examDate: r.exam_date,
  totalMarks: Number(r.total_marks),
  passingMarks: Number(r.passing_marks),
  resultCount: r.result_count,
});

async function fetchExam(db, id) {
  const { rows } = await db.query(`${SELECT_EXAM} WHERE x.exam_id = $1`, [id]);
  return rows[0] ? formatExam(rows[0]) : null;
}

async function fetchSubjects(db, examId) {
  const { rows } = await db.query(`${SELECT_SUBJECTS} WHERE es.exam_id = $1 ORDER BY c.subject_title`, [examId]);
  return rows.map(formatSubject);
}

// marks: a number from min to 9999.99 with at most 2 decimals
function isMarks(n, min, strictlyAbove = false) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n > 9999.99) return false;
  if (strictlyAbove ? n <= min : n < min) return false;
  return Math.abs(Math.round(n * 100) - n * 100) < 1e-6;
}

// ---------- POST /api/exams ----------
// body: { examTitle, darjaId, examType: "Term" | "Annual", startDate, endDate, sessionId (optional) }
export async function createExam(req, res, next) {
  try {
    const b = req.body || {};
    const errors = [];
    const title = typeof b.examTitle === 'string' ? b.examTitle.trim() : '';
    if (title.length < 2 || title.length > 150) errors.push('examTitle must be 2 to 150 characters');
    if (!isId(b.darjaId)) errors.push('darjaId is required (whole number)');
    if (!EXAM_TYPES.includes(b.examType)) errors.push('examType must be Term or Annual');
    if (!isValidDate(b.startDate)) errors.push('startDate must be a real date like 2026-09-01');
    if (!isValidDate(b.endDate)) errors.push('endDate must be a real date like 2026-09-10');
    if (isValidDate(b.startDate) && isValidDate(b.endDate) && b.endDate < b.startDate) errors.push('endDate cannot be before startDate');
    if (b.sessionId !== undefined && !isId(b.sessionId)) errors.push('sessionId must be a whole number');
    if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });

    const ses = b.sessionId === undefined
      ? await pool.query("SELECT session_id, status, start_date, end_date FROM academic_session WHERE status = 'Active'")
      : await pool.query('SELECT session_id, status, start_date, end_date FROM academic_session WHERE session_id = $1', [b.sessionId]);
    if (!ses.rows[0]) {
      return b.sessionId === undefined
        ? res.status(409).json({ status: 'error', message: 'There is no Active session. Create or activate one first' })
        : res.status(404).json({ status: 'error', message: 'Session not found' });
    }
    const s = ses.rows[0];
    if (s.status === 'Closed') return res.status(409).json({ status: 'error', message: 'This session is Closed' });
    if (b.startDate < s.start_date || b.endDate > s.end_date) {
      return res.status(400).json({ status: 'error', message: `Exam dates must be inside the session (${s.start_date} to ${s.end_date})` });
    }

    const dj = await pool.query('SELECT 1 FROM darja WHERE darja_id = $1', [b.darjaId]);
    if (!dj.rows[0]) return res.status(404).json({ status: 'error', message: 'Darja not found' });

    const ins = await pool.query(
      `INSERT INTO examination (exam_title, session_id, darja_id, exam_type, start_date, end_date)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING exam_id`,
      [title, s.session_id, b.darjaId, b.examType, b.startDate, b.endDate]
    );
    const data = await fetchExam(pool, ins.rows[0].exam_id);
    await writeAudit({
      action: 'CREATE_EXAM', entityType: 'examination', entityId: data.id, performedBy: req.user.id,
      newValue: { title, darjaId: b.darjaId, type: b.examType, startDate: b.startDate, endDate: b.endDate }, ip: req.ip,
    });
    res.status(201).json({ status: 'success', message: 'Exam created', data });
  } catch (err) {
    next(err); // "at most 3 exams" and duplicate title come back as clear messages
  }
}

// ---------- GET /api/exams?sessionId=&darjaId=&status=&page=&limit= ----------
export async function listExams(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const ids = {};
    for (const key of ['sessionId', 'darjaId']) {
      ids[key] = null;
      if (req.query[key] !== undefined) {
        ids[key] = parseId(req.query[key]);
        if (!ids[key]) return res.status(400).json({ status: 'error', message: `Invalid ${key}` });
      }
    }
    const status = req.query.status ?? null;
    if (status !== null && !STATUS_ORDER.includes(status)) {
      return res.status(400).json({ status: 'error', message: 'status must be Scheduled, Ongoing or Completed' });
    }
    const where = `WHERE ($1::int IS NULL OR x.session_id = $1) AND ($2::int IS NULL OR x.darja_id = $2) AND ($3::text IS NULL OR x.status = $3)`;
    const params = [ids.sessionId, ids.darjaId, status];
    const total = await pool.query(`SELECT COUNT(*)::int AS n FROM examination x ${where}`, params);
    const { rows } = await pool.query(
      `${SELECT_EXAM} ${where} ORDER BY x.start_date DESC, x.exam_id DESC LIMIT $4 OFFSET $5`,
      [...params, limit, offset]
    );
    res.json({
      status: 'success',
      data: rows.map(formatExam),
      pagination: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/exams/:id ----------
export async function getExam(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid exam id' });
    const exam = await fetchExam(pool, id);
    if (!exam) return res.status(404).json({ status: 'error', message: 'Exam not found' });
    res.json({ status: 'success', data: { ...exam, subjects: await fetchSubjects(pool, id) } });
  } catch (err) {
    next(err);
  }
}

// ---------- PUT /api/exams/:id ----------   body: any of { examTitle, examType, startDate, endDate }
// Only while the exam is Scheduled. The darja and the session cannot be changed.
export async function updateExam(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid exam id' });
    const b = req.body || {};
    const errors = [];
    const sets = {};
    if (b.examTitle !== undefined) {
      const t = typeof b.examTitle === 'string' ? b.examTitle.trim() : '';
      if (t.length < 2 || t.length > 150) errors.push('examTitle must be 2 to 150 characters');
      else sets.exam_title = t;
    }
    if (b.examType !== undefined) {
      if (!EXAM_TYPES.includes(b.examType)) errors.push('examType must be Term or Annual');
      else sets.exam_type = b.examType;
    }
    for (const [k, col] of [['startDate', 'start_date'], ['endDate', 'end_date']]) {
      if (b[k] !== undefined) {
        if (!isValidDate(b[k])) errors.push(`${k} must be a real date like 2026-09-01`);
        else sets[col] = b[k];
      }
    }
    if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    if (Object.keys(sets).length === 0) return res.status(400).json({ status: 'error', message: 'Send at least one field to change' });

    const cur = await pool.query(
      `SELECT x.*, ses.start_date AS ses_start, ses.end_date AS ses_end
         FROM examination x JOIN academic_session ses ON ses.session_id = x.session_id WHERE x.exam_id = $1`,
      [id]
    );
    const e = cur.rows[0];
    if (!e) return res.status(404).json({ status: 'error', message: 'Exam not found' });
    if (e.status !== 'Scheduled') return res.status(409).json({ status: 'error', message: `Only a Scheduled exam can be edited. This exam is ${e.status}` });

    const start = sets.start_date ?? e.start_date;
    const end = sets.end_date ?? e.end_date;
    if (end < start) return res.status(400).json({ status: 'error', message: 'endDate cannot be before startDate' });
    if (start < e.ses_start || end > e.ses_end) {
      return res.status(400).json({ status: 'error', message: `Exam dates must be inside the session (${e.ses_start} to ${e.ses_end})` });
    }
    const out = await pool.query(
      'SELECT 1 FROM exam_subject WHERE exam_id = $1 AND exam_date IS NOT NULL AND (exam_date < $2 OR exam_date > $3) LIMIT 1',
      [id, start, end]
    );
    if (out.rows[0]) {
      return res.status(409).json({ status: 'error', message: 'A subject paper date would fall outside these dates. Change that subject first' });
    }

    const keys = Object.keys(sets); // only our own fixed column names
    await pool.query(
      `UPDATE examination SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE exam_id = $1`,
      [id, ...keys.map((k) => sets[k])]
    );
    await writeAudit({
      action: 'UPDATE_EXAM', entityType: 'examination', entityId: id, performedBy: req.user.id,
      oldValue: { title: e.exam_title, type: e.exam_type, startDate: e.start_date, endDate: e.end_date },
      newValue: sets, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Exam updated', data: await fetchExam(pool, id) });
  } catch (err) {
    next(err);
  }
}

// ---------- PATCH /api/exams/:id/status ----------   body: { status }  Scheduled -> Ongoing -> Completed (one step at a time)
export async function changeExamStatus(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid exam id' });
    const status = req.body && req.body.status;
    if (!STATUS_ORDER.includes(status)) return res.status(400).json({ status: 'error', message: 'status must be Scheduled, Ongoing or Completed' });

    const cur = await pool.query('SELECT status FROM examination WHERE exam_id = $1', [id]);
    if (!cur.rows[0]) return res.status(404).json({ status: 'error', message: 'Exam not found' });
    const from = cur.rows[0].status;
    if (STATUS_ORDER.indexOf(status) !== STATUS_ORDER.indexOf(from) + 1) {
      return res.status(409).json({ status: 'error', message: `An exam can only move one step forward. It is ${from} now` });
    }
    if (status === 'Ongoing') {
      const n = await pool.query('SELECT COUNT(*)::int AS n FROM exam_subject WHERE exam_id = $1', [id]);
      if (n.rows[0].n === 0) return res.status(409).json({ status: 'error', message: 'Add at least one subject before starting the exam' });
    }
    await pool.query('UPDATE examination SET status = $2 WHERE exam_id = $1', [id, status]);
    await writeAudit({
      action: 'CHANGE_EXAM_STATUS', entityType: 'examination', entityId: id, performedBy: req.user.id,
      oldValue: { status: from }, newValue: { status }, ip: req.ip,
    });
    res.json({ status: 'success', message: `Exam is now ${status}`, data: await fetchExam(pool, id) });
  } catch (err) {
    next(err);
  }
}

// ---------- POST /api/exams/:id/subjects ----------
// body: { courseId, totalMarks, passingMarks (default 0), examDate (optional), staffId (optional) }
// If staffId is not sent, the teacher assigned to this subject is used.
export async function addExamSubject(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid exam id' });
    const b = req.body || {};
    const errors = [];
    if (!isId(b.courseId)) errors.push('courseId is required (whole number)');
    if (!isMarks(b.totalMarks, 0, true)) errors.push('totalMarks must be a number above 0 (up to 2 decimals)');
    const passing = b.passingMarks === undefined ? 0 : b.passingMarks;
    if (!isMarks(passing, 0)) errors.push('passingMarks must be a number, 0 or more (up to 2 decimals)');
    else if (typeof b.totalMarks === 'number' && passing > b.totalMarks) errors.push('passingMarks cannot be more than totalMarks');
    if (b.examDate !== undefined && b.examDate !== null && !isValidDate(b.examDate)) errors.push('examDate must be a real date like 2026-09-02');
    if (b.staffId !== undefined && !isId(b.staffId)) errors.push('staffId must be a whole number');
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
// body: any of { totalMarks, passingMarks, examDate, staffId }
// Once marks exist for this subject, totalMarks and passingMarks cannot be changed.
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
      if (!isMarks(b.totalMarks, 0, true)) errors.push('totalMarks must be a number above 0 (up to 2 decimals)');
      else sets.total_marks = b.totalMarks;
    }
    if (b.passingMarks !== undefined) {
      if (!isMarks(b.passingMarks, 0)) errors.push('passingMarks must be a number, 0 or more (up to 2 decimals)');
      else sets.passing_marks = b.passingMarks;
    }
    if (b.examDate !== undefined) {
      if (b.examDate !== null && !isValidDate(b.examDate)) errors.push('examDate must be a real date like 2026-09-02');
      else if (b.examDate && (b.examDate < o.start_date || b.examDate > o.end_date)) errors.push(`examDate must be inside the exam dates (${o.start_date} to ${o.end_date})`);
      else sets.exam_date = b.examDate;
    }
    if (b.staffId !== undefined) {
      if (!isId(b.staffId)) errors.push('staffId must be a whole number');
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

    const keys = Object.keys(sets); // only our own fixed column names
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
// Only a subject that has no marks yet can be taken out of the exam.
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
    if (cur.rows[0].status !== 'Scheduled') return res.status(409).json({ status: 'error', message: `Subjects can be removed only while the exam is Scheduled. It is ${cur.rows[0].status}` });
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