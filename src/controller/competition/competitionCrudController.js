import pool from '../../config/db.js';
import { writeAudit } from '../../audit/audit.js';
import { safeRollback } from '../../utils/dbTransaction.js';
import { parseId, isValidDate, getPagination } from '../../utils/helper.js';
import { roundMoney as money } from '../../utils/formatters.js';
import {
  STATUSES,
  SELECT_C,
  CRITERIA_SQL,
  JUDGES_SQL,
  PARTICIPANTS_SQL,
  formatCompetition,
  formatCriteria,
  formatJudge,
  formatParticipant,
  lockCompetition,
  readFields,
} from './competitionHelpers.js';

// ---------- POST /api/competitions ----------
export async function createCompetition(req, res, next) {
  try {
    const { errors, v } = readFields(req.body || {}, { required: true });
    if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    const ins = await pool.query(
      `INSERT INTO competition (title, competition_date, level_category, max_marks, scoring_policy, created_by)
       VALUES ($1, $2, $3, $4, COALESCE($5, 'Average'), $6) RETURNING competition_id`,
      [v.title, v.competition_date, v.level_category ?? null, v.max_marks, v.scoring_policy ?? null, req.user.id]
    );
    const out = await pool.query(`${SELECT_C} WHERE c.competition_id = $1`, [ins.rows[0].competition_id]);
    await writeAudit({
      action: 'CREATE_COMPETITION', entityType: 'competition', entityId: ins.rows[0].competition_id, performedBy: req.user.id,
      newValue: { title: v.title, date: v.competition_date, maxMarks: v.max_marks }, ip: req.ip,
    });
    res.status(201).json({ status: 'success', message: 'Competition created (status Upcoming)', data: formatCompetition(out.rows[0]) });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/competitions?status=&fromDate=&toDate=&page=&limit= ----------
export async function listCompetitions(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const status = req.query.status ?? null;
    if (status !== null && !STATUSES.includes(status)) {
      return res.status(400).json({ status: 'error', message: `status must be one of: ${STATUSES.join(', ')}` });
    }
    for (const key of ['fromDate', 'toDate']) {
      if (req.query[key] !== undefined && !isValidDate(req.query[key])) {
        return res.status(400).json({ status: 'error', message: `${key} must be a real date like 2027-01-01` });
      }
    }
    const where = `WHERE ($1::text IS NULL OR c.status = $1) AND ($2::date IS NULL OR c.competition_date >= $2) AND ($3::date IS NULL OR c.competition_date <= $3)`;
    const params = [status, req.query.fromDate ?? null, req.query.toDate ?? null];
    const total = await pool.query(`SELECT COUNT(*)::int AS n FROM competition c ${where}`, params);
    const { rows } = await pool.query(
      `${SELECT_C} ${where} ORDER BY c.competition_date DESC, c.competition_id DESC LIMIT $4 OFFSET $5`,
      [...params, limit, offset]
    );
    res.json({
      status: 'success',
      data: rows.map(formatCompetition),
      pagination: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/competitions/:id ----------
export async function getCompetition(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid competition id' });
    const { rows } = await pool.query(`${SELECT_C} WHERE c.competition_id = $1`, [id]);
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Competition not found' });
    const [cr, ju, pa] = await Promise.all([
      pool.query(CRITERIA_SQL, [id]),
      pool.query(JUDGES_SQL, [id]),
      pool.query(PARTICIPANTS_SQL, [id]),
    ]);
    res.json({
      status: 'success',
      data: {
        ...formatCompetition(rows[0]),
        criteria: cr.rows.map(formatCriteria),
        judges: ju.rows.map(formatJudge),
        participants: pa.rows.map(formatParticipant),
      },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- PUT /api/competitions/:id ----------
export async function updateCompetition(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid competition id' });
  const { errors, v } = readFields(req.body || {}, { required: false });
  if (!errors.length && !Object.keys(v).length) errors.push('Send at least one field to change');
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const c = await lockCompetition(client, res, id);
    if (!c) return;
    if (c.status !== 'Upcoming') {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: `Only an Upcoming competition can be changed. This one is ${c.status}` });
    }
    if (v.max_marks !== undefined) {
      const t = await client.query('SELECT COALESCE(SUM(max_marks), 0) AS s FROM competition_criteria WHERE competition_id = $1', [id]);
      if (v.max_marks < Number(t.rows[0].s)) {
        await safeRollback(client);
        return res.status(409).json({ status: 'error', message: `maxMarks cannot be below the criteria total (${money(t.rows[0].s)})` });
      }
    }
    const cols = Object.keys(v);
    await client.query(
      `UPDATE competition SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE competition_id = $1`,
      [id, ...cols.map((k) => v[k])]
    );
    const out = await client.query(`${SELECT_C} WHERE c.competition_id = $1`, [id]);
    await client.query('COMMIT');
    await writeAudit({
      action: 'UPDATE_COMPETITION', entityType: 'competition', entityId: id, performedBy: req.user.id,
      oldValue: Object.fromEntries(cols.map((k) => [k, c[k]])), newValue: v, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Competition updated', data: formatCompetition(out.rows[0]) });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- PATCH /api/competitions/:id/start ----------
export async function startCompetition(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid competition id' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const c = await lockCompetition(client, res, id);
    if (!c) return;
    if (c.status !== 'Upcoming') {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: `Only an Upcoming competition can be started. This one is ${c.status}` });
    }
    const t = await client.query('SELECT COALESCE(SUM(max_marks), 0) AS s FROM competition_criteria WHERE competition_id = $1', [id]);
    const j = await client.query('SELECT COUNT(*)::int AS n FROM competition_judge WHERE competition_id = $1', [id]);
    const p = await client.query("SELECT COUNT(*)::int AS n FROM competition_participation WHERE competition_id = $1 AND status = 'Registered'", [id]);
    const problems = [];
    if (money(t.rows[0].s) !== Number(c.max_marks)) {
      problems.push(`Criteria total is ${money(t.rows[0].s)} but maxMarks is ${Number(c.max_marks)}. They must be equal`);
    }
    if (j.rows[0].n < 1) problems.push('Add at least one judge');
    if (p.rows[0].n < 1) problems.push('Add at least one student');
    if (problems.length) {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: 'The competition is not ready to start', errors: problems });
    }
    await client.query("UPDATE competition SET status = 'Ongoing' WHERE competition_id = $1", [id]);
    const out = await client.query(`${SELECT_C} WHERE c.competition_id = $1`, [id]);
    await client.query('COMMIT');
    await writeAudit({
      action: 'START_COMPETITION', entityType: 'competition', entityId: id, performedBy: req.user.id,
      oldValue: { status: 'Upcoming' }, newValue: { status: 'Ongoing' }, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Competition started. Judges can now give marks', data: formatCompetition(out.rows[0]) });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}
