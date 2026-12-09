import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId } from '../utils/helper.js';

const money = (n) => Math.round(Number(n) * 100) / 100;

async function rollback(client) {
  try {
    await client.query('ROLLBACK');
  } catch {
    /* ignore */
  }
}

async function lockCompetition(client, res, id) {
  const r = await client.query('SELECT * FROM competition WHERE competition_id = $1 FOR UPDATE', [id]);
  if (!r.rows[0]) {
    await client.query('ROLLBACK');
    res.status(404).json({ status: 'error', message: 'Competition not found' });
    return null;
  }
  return r.rows[0];
}

// Which judge has not finished marking which student? Returns a list of short messages.
async function missingMarks(client, id) {
  const { rows } = await client.query(
    `SELECT st.full_name AS judge_name, s.admission_no, s.full_name AS student_name, k.n AS needed,
            (SELECT COUNT(*)::int FROM competition_evaluation e WHERE e.judge_assignment_id = j.judge_assignment_id AND e.participation_id = p.participation_id) AS given
       FROM competition_judge j
       JOIN staff st ON st.staff_id = j.staff_id
       CROSS JOIN (SELECT COUNT(*)::int AS n FROM competition_criteria WHERE competition_id = $1) k
       JOIN competition_participation p ON p.competition_id = j.competition_id AND p.status <> 'Withdrawn'
       JOIN student s ON s.student_id = p.student_id
      WHERE j.competition_id = $1
      ORDER BY st.full_name, s.admission_no`,
    [id]
  );
  return rows.filter((r) => r.given < r.needed).map((r) => `Judge ${r.judge_name} has not finished marking ${r.student_name} (${r.admission_no}): ${r.given} of ${r.needed} criteria`);
}

// Works out every student's judge totals, final score and position, using the competition's scoring policy.
// Average = mean of the judge totals. Sum = sum of the judge totals. Highest = the biggest judge total.
// Same score = same position (e.g. 1, 1, 3).
async function computeResults(client, comp) {
  const id = comp.competition_id;
  const judges = await client.query(
    `SELECT j.judge_assignment_id, j.role, s.full_name FROM competition_judge j JOIN staff s ON s.staff_id = j.staff_id
      WHERE j.competition_id = $1 ORDER BY j.role, s.full_name`,
    [id]
  );
  const parts = await client.query(
    `SELECT p.participation_id, p.group_name, p.status, s.student_id, s.admission_no, s.full_name
       FROM competition_participation p JOIN student s ON s.student_id = p.student_id
      WHERE p.competition_id = $1 AND p.status <> 'Withdrawn' ORDER BY s.admission_no`,
    [id]
  );
  const sums = await client.query(
    'SELECT judge_assignment_id, participation_id, SUM(marks_given) AS total FROM competition_evaluation WHERE competition_id = $1 GROUP BY judge_assignment_id, participation_id',
    [id]
  );
  const tot = new Map(sums.rows.map((r) => [`${r.judge_assignment_id}:${r.participation_id}`, Number(r.total)]));
  const rows = parts.rows.map((p) => {
    const judgeTotals = judges.rows.map((j) => ({ judge: j.full_name, role: j.role, total: money(tot.get(`${j.judge_assignment_id}:${p.participation_id}`) ?? 0) }));
    const t = judgeTotals.map((x) => x.total);
    let score = 0;
    if (t.length) {
      if (comp.scoring_policy === 'Sum') score = t.reduce((a, b) => a + b, 0);
      else if (comp.scoring_policy === 'Highest') score = Math.max(...t);
      else score = t.reduce((a, b) => a + b, 0) / t.length;
    }
    return {
      participationId: p.participation_id,
      student: { id: p.student_id, admissionNo: p.admission_no, fullName: p.full_name },
      groupName: p.group_name,
      judgeTotals,
      finalScore: money(score),
    };
  });
  for (const r of rows) r.position = 1 + rows.filter((o) => o.finalScore > r.finalScore).length;
  rows.sort((a, b) => a.position - b.position || a.student.admissionNo.localeCompare(b.student.admissionNo));
  return rows;
}

// ---------- PATCH /api/competitions/:id/complete ----------
// Ongoing -> Completed. Every judge must have marked every student on every criteria.
export async function completeCompetition(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid competition id' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const c = await lockCompetition(client, res, id);
    if (!c) return;
    if (c.status !== 'Ongoing') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Only an Ongoing competition can be completed. This one is ${c.status}` });
    }
    const left = await missingMarks(client, id);
    if (left.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'Some marks are still missing', errors: left.slice(0, 50) });
    }
    const n = await client.query("SELECT COUNT(*)::int AS n FROM competition_participation WHERE competition_id = $1 AND status <> 'Withdrawn'", [id]);
    if (n.rows[0].n < 1) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'There is no student left in this competition' });
    }
    await client.query("UPDATE competition SET status = 'Completed' WHERE competition_id = $1", [id]);
    await client.query("UPDATE competition_participation SET status = 'Evaluated' WHERE competition_id = $1 AND status = 'Registered'", [id]);
    await client.query('COMMIT');
    await writeAudit({ action: 'COMPLETE_COMPETITION', entityType: 'competition', entityId: id, performedBy: req.user.id, oldValue: { status: 'Ongoing' }, newValue: { status: 'Completed' }, ip: req.ip });
    res.json({ status: 'success', message: 'Competition completed. Check the results, then publish them' });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- PATCH /api/competitions/:id/reopen ----------
// body: { reason }. Completed -> Ongoing, so judges can correct marks. Not possible after Published.
export async function reopenCompetition(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid competition id' });
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (reason.length < 5 || reason.length > 300) {
    return res.status(400).json({ status: 'error', message: 'Validation failed', errors: ['reason is required (5 to 300 characters)'] });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const c = await lockCompetition(client, res, id);
    if (!c) return;
    if (c.status !== 'Completed') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Only a Completed competition can be reopened. This one is ${c.status}` });
    }
    await client.query("UPDATE competition SET status = 'Ongoing' WHERE competition_id = $1", [id]);
    await client.query("UPDATE competition_participation SET status = 'Registered' WHERE competition_id = $1 AND status = 'Evaluated'", [id]);
    await client.query('COMMIT');
    await writeAudit({ action: 'REOPEN_COMPETITION', entityType: 'competition', entityId: id, performedBy: req.user.id, oldValue: { status: 'Completed' }, newValue: { status: 'Ongoing', reason }, ip: req.ip });
    res.json({ status: 'success', message: 'Competition reopened. Judges can correct marks' });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- GET /api/competitions/:id/results ----------
// Completed: worked out now (a preview). Published: the saved final result.
export async function competitionResults(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid competition id' });
    const c = (await pool.query('SELECT * FROM competition WHERE competition_id = $1', [id])).rows[0];
    if (!c) return res.status(404).json({ status: 'error', message: 'Competition not found' });
    if (c.status !== 'Completed' && c.status !== 'Published') {
      return res.status(409).json({ status: 'error', message: `Results are available after the competition is Completed. This one is ${c.status}` });
    }
    const rows = await computeResults(pool, c);
    res.json({
      status: 'success',
      data: {
        id: c.competition_id,
        title: c.title,
        status: c.status,
        maxMarks: Number(c.max_marks),
        scoringPolicy: c.scoring_policy,
        published: c.status === 'Published',
        results: rows,
      },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- PATCH /api/competitions/:id/publish ----------
// Completed -> Published. Saves final score and position for every student. After this nothing can change.
export async function publishCompetition(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid competition id' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const c = await lockCompetition(client, res, id);
    if (!c) return;
    if (c.status !== 'Completed') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Only a Completed competition can be published. This one is ${c.status}` });
    }
    const rows = await computeResults(client, c);
    for (const r of rows) {
      await client.query(
        "UPDATE competition_participation SET final_score = $2, position_secured = $3, status = 'Published' WHERE participation_id = $1",
        [r.participationId, r.finalScore, r.position]
      );
    }
    await client.query("UPDATE competition SET status = 'Published' WHERE competition_id = $1", [id]);
    await client.query('COMMIT');
    await writeAudit({
      action: 'PUBLISH_COMPETITION', entityType: 'competition', entityId: id, performedBy: req.user.id,
      oldValue: { status: 'Completed' }, newValue: { status: 'Published', students: rows.length, winnerCount: rows.filter((r) => r.position === 1).length }, ip: req.ip,
    });
    res.json({
      status: 'success',
      message: 'Results published',
      data: { id, students: rows.length, winners: rows.filter((r) => r.position === 1).map((r) => ({ student: r.student, finalScore: r.finalScore })) },
    });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}