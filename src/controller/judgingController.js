import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId } from '../utils/helper.js';

const money = (n) => Math.round(Number(n) * 100) / 100;
const noStaff = (res) => res.status(403).json({ status: 'error', message: 'No staff profile is linked to this account' });
const notJudge = (res) => res.status(403).json({ status: 'error', message: 'You are not a judge of this competition' });

// ---------- GET /api/judging/my-competitions ----------
// Competitions where this teacher is a judge (not Upcoming ones), with his own progress.
export async function myCompetitions(req, res, next) {
  try {
    if (!req.user.staffId) return noStaff(res);
    const { rows } = await pool.query(
      `SELECT c.competition_id, c.title, c.competition_date, c.level_category, c.max_marks, c.status, j.role, j.judge_assignment_id,
              (SELECT COUNT(*)::int FROM competition_criteria k WHERE k.competition_id = c.competition_id) AS criteria_count,
              (SELECT COUNT(*)::int FROM competition_participation p WHERE p.competition_id = c.competition_id AND p.status <> 'Withdrawn') AS participants_count,
              (SELECT COUNT(*)::int FROM competition_participation p
                WHERE p.competition_id = c.competition_id AND p.status <> 'Withdrawn'
                  AND (SELECT COUNT(*) FROM competition_evaluation e WHERE e.judge_assignment_id = j.judge_assignment_id AND e.participation_id = p.participation_id)
                      = (SELECT COUNT(*) FROM competition_criteria k WHERE k.competition_id = c.competition_id)) AS marked_count
         FROM competition_judge j JOIN competition c ON c.competition_id = j.competition_id
        WHERE j.staff_id = $1 AND c.status <> 'Upcoming'
        ORDER BY c.competition_date DESC, c.competition_id DESC`,
      [req.user.staffId]
    );
    res.json({
      status: 'success',
      data: rows.map((r) => ({
        id: r.competition_id,
        title: r.title,
        date: r.competition_date,
        levelCategory: r.level_category,
        maxMarks: Number(r.max_marks),
        status: r.status,
        myRole: r.role,
        participants: r.participants_count,
        markedByMe: r.marked_count,
        remainingForMe: r.participants_count - r.marked_count,
      })),
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/judging/competitions/:id ----------
// The criteria, and every student with the marks THIS judge gave so far. A judge never sees other judges' marks.
export async function judgingSheet(req, res, next) {
  try {
    if (!req.user.staffId) return noStaff(res);
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid competition id' });
    const j = await pool.query('SELECT judge_assignment_id, role FROM competition_judge WHERE competition_id = $1 AND staff_id = $2', [id, req.user.staffId]);
    if (!j.rows[0]) {
      const exists = await pool.query('SELECT 1 FROM competition WHERE competition_id = $1', [id]);
      return exists.rows[0] ? notJudge(res) : res.status(404).json({ status: 'error', message: 'Competition not found' });
    }
    const jid = j.rows[0].judge_assignment_id;
    const comp = await pool.query('SELECT competition_id, title, competition_date, max_marks, status FROM competition WHERE competition_id = $1', [id]);
    const cr = await pool.query('SELECT criteria_id, criteria_name, max_marks FROM competition_criteria WHERE competition_id = $1 ORDER BY criteria_id', [id]);
    const pa = await pool.query(
      `SELECT p.participation_id, p.group_name, s.student_id, s.admission_no, s.full_name
         FROM competition_participation p JOIN student s ON s.student_id = p.student_id
        WHERE p.competition_id = $1 AND p.status <> 'Withdrawn' ORDER BY s.admission_no`,
      [id]
    );
    const ev = await pool.query('SELECT participation_id, criteria_id, marks_given, comments FROM competition_evaluation WHERE judge_assignment_id = $1', [jid]);
    const byPart = new Map();
    for (const e of ev.rows) {
      if (!byPart.has(e.participation_id)) byPart.set(e.participation_id, []);
      byPart.get(e.participation_id).push({ criteriaId: e.criteria_id, marksGiven: Number(e.marks_given), comments: e.comments });
    }
    const c = comp.rows[0];
    res.json({
      status: 'success',
      data: {
        id: c.competition_id,
        title: c.title,
        date: c.competition_date,
        maxMarks: Number(c.max_marks),
        status: c.status,
        myRole: j.rows[0].role,
        criteria: cr.rows.map((k) => ({ id: k.criteria_id, criteriaName: k.criteria_name, maxMarks: Number(k.max_marks) })),
        participants: pa.rows.map((p) => {
          const marks = byPart.get(p.participation_id) ?? [];
          return {
            participationId: p.participation_id,
            student: { id: p.student_id, admissionNo: p.admission_no, fullName: p.full_name },
            groupName: p.group_name,
            marked: marks.length === cr.rows.length && cr.rows.length > 0,
            myTotal: marks.length ? money(marks.reduce((s, m) => s + m.marksGiven, 0)) : null,
            marks,
          };
        }),
      },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- PUT /api/judging/competitions/:id/participants/:participationId ----------
// body: { marks: [ { criteriaId, marksGiven, comments (optional) } ] }  -> one line for EVERY criteria of the competition.
// Only while the competition is Ongoing. Sending again replaces this judge's earlier marks for that student.
export async function giveMarks(req, res, next) {
  if (!req.user.staffId) return noStaff(res);
  const id = parseId(req.params.id);
  const pid = parseId(req.params.participationId);
  if (!id || !pid) return res.status(400).json({ status: 'error', message: 'Invalid id' });
  const marks = req.body?.marks;
  if (!Array.isArray(marks) || marks.length < 1 || marks.length > 50) {
    return res.status(400).json({ status: 'error', message: 'Validation failed', errors: ['marks must be a list with one line for every criteria'] });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const comp = await client.query('SELECT status FROM competition WHERE competition_id = $1 FOR SHARE', [id]);
    if (!comp.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Competition not found' });
    }
    const j = await client.query('SELECT judge_assignment_id FROM competition_judge WHERE competition_id = $1 AND staff_id = $2', [id, req.user.staffId]);
    if (!j.rows[0]) {
      await client.query('ROLLBACK');
      return notJudge(res);
    }
    if (comp.rows[0].status !== 'Ongoing') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Marks can only be given while the competition is Ongoing. This one is ${comp.rows[0].status}` });
    }
    const p = await client.query('SELECT status FROM competition_participation WHERE participation_id = $1 AND competition_id = $2', [pid, id]);
    if (!p.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Student not found in this competition' });
    }
    if (p.rows[0].status === 'Withdrawn') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'This student is withdrawn. No marks can be given' });
    }

    const cr = await client.query('SELECT criteria_id, criteria_name, max_marks FROM competition_criteria WHERE competition_id = $1', [id]);
    const cmap = new Map(cr.rows.map((c) => [c.criteria_id, c]));
    const errors = [];
    const seen = new Set();
    const clean = [];
    marks.forEach((m, i) => {
      const at = `marks[${i}]`;
      if (!m || typeof m !== 'object') return errors.push(`${at} must be an object`);
      const crit = Number.isInteger(m.criteriaId) ? cmap.get(m.criteriaId) : null;
      if (!crit) return errors.push(`${at}.criteriaId is not a criteria of this competition`);
      if (seen.has(m.criteriaId)) return errors.push(`${at}: criteria ${m.criteriaId} is listed twice`);
      seen.add(m.criteriaId);
      const mg = m.marksGiven;
      if (typeof mg !== 'number' || !Number.isFinite(mg) || mg < 0 || Math.abs(Math.round(mg * 100) - mg * 100) > 1e-6) {
        return errors.push(`${at}.marksGiven must be a number from 0 (up to 2 decimals)`);
      }
      if (mg > Number(crit.max_marks)) return errors.push(`${at}: ${crit.criteria_name} marks cannot be more than ${Number(crit.max_marks)}`);
      let comments = null;
      if (m.comments !== undefined && m.comments !== null && m.comments !== '') {
        if (typeof m.comments !== 'string' || m.comments.trim().length > 300) return errors.push(`${at}.comments must be text up to 300 characters`);
        comments = m.comments.trim();
      }
      clean.push({ criteriaId: m.criteriaId, marksGiven: mg, comments });
    });
    if (!errors.length && clean.length !== cr.rows.length) errors.push(`Give marks for all ${cr.rows.length} criteria`);
    if (errors.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    }

    const jid = j.rows[0].judge_assignment_id;
    const old = await client.query('SELECT COALESCE(SUM(marks_given), 0) AS s, COUNT(*)::int AS n FROM competition_evaluation WHERE judge_assignment_id = $1 AND participation_id = $2', [jid, pid]);
    for (const m of clean) {
      await client.query(
        `INSERT INTO competition_evaluation (competition_id, judge_assignment_id, participation_id, criteria_id, marks_given, comments, submitted_at)
         VALUES ($1, $2, $3, $4, $5, $6, now())
         ON CONFLICT (judge_assignment_id, participation_id, criteria_id)
         DO UPDATE SET marks_given = EXCLUDED.marks_given, comments = EXCLUDED.comments, submitted_at = now()`,
        [id, jid, pid, m.criteriaId, m.marksGiven, m.comments]
      );
    }
    await client.query('COMMIT');
    const total = money(clean.reduce((s, m) => s + m.marksGiven, 0));
    await writeAudit({
      action: 'GIVE_COMPETITION_MARKS', entityType: 'competition_participation', entityId: pid, performedBy: req.user.id,
      oldValue: old.rows[0].n ? { total: money(old.rows[0].s) } : null, newValue: { competitionId: id, judgeAssignmentId: jid, total }, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Marks saved', data: { participationId: pid, total, marks: clean } });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    next(err);
  } finally {
    client.release();
  }
}