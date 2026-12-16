import pool from '../../config/db.js';
import { writeAudit } from '../../audit/audit.js';
import { parseId, isPositiveIntId, isValidDate, getPagination } from '../../utils/helper.js';
import {
  EXAM_TYPES,
  STATUS_ORDER,
  SELECT_EXAM,
  formatExam,
  fetchExam,
  fetchSubjects,
} from './examHelpers.js';

// ---------- POST /api/exams ----------
export async function createExam(req, res, next) {
  try {
    const b = req.body || {};
    const errors = [];
    const title = typeof b.examTitle === 'string' ? b.examTitle.trim() : '';
    if (title.length < 2 || title.length > 150) errors.push('examTitle must be 2 to 150 characters');
    if (!isPositiveIntId(b.darjaId)) errors.push('darjaId is required (whole number)');
    if (!EXAM_TYPES.includes(b.examType)) errors.push('examType must be Term or Annual');
    if (!isValidDate(b.startDate)) errors.push('startDate must be a real date like 2026-09-01');
    if (!isValidDate(b.endDate)) errors.push('endDate must be a real date like 2026-09-10');
    if (isValidDate(b.startDate) && isValidDate(b.endDate) && b.endDate < b.startDate) errors.push('endDate cannot be before startDate');
    if (b.sessionId !== undefined && !isPositiveIntId(b.sessionId)) errors.push('sessionId must be a whole number');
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
    next(err);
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

// ---------- PUT /api/exams/:id ----------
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

    const keys = Object.keys(sets);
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

// ---------- PATCH /api/exams/:id/status ----------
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
