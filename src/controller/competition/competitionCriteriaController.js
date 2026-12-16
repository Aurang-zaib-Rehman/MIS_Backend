import pool from '../../config/db.js';
import { writeAudit } from '../../audit/audit.js';
import { safeRollback } from '../../utils/dbTransaction.js';
import { parseId } from '../../utils/helper.js';
import { roundMoney as money } from '../../utils/formatters.js';
import {
  isCompetitionMarks,
  formatCriteria,
  lockCompetition,
} from './competitionHelpers.js';

export function readCriteria(b, { required }) {
  const errors = [];
  const v = {};
  if (b.criteriaName !== undefined || required) {
    if (typeof b.criteriaName !== 'string' || b.criteriaName.trim().length < 2 || b.criteriaName.trim().length > 100) {
      errors.push('criteriaName is required (2 to 100 characters)');
    } else v.criteria_name = b.criteriaName.trim();
  }
  if (b.maxMarks !== undefined || required) {
    if (!isCompetitionMarks(b.maxMarks)) errors.push('maxMarks must be a number above 0 (up to 2 decimals)');
    else v.max_marks = b.maxMarks;
  }
  return { errors, v };
}

// Checks the competition is Upcoming and that the criteria total stays within maxMarks.
export async function criteriaGuard(client, res, compId, { excludeId = null, newMax = 0 }) {
  const c = await lockCompetition(client, res, compId);
  if (!c) return null;
  if (c.status !== 'Upcoming') {
    await safeRollback(client);
    res.status(409).json({
      status: 'error',
      message: `Criteria can only be changed while the competition is Upcoming. This one is ${c.status}`,
    });
    return null;
  }
  const t = await client.query(
    'SELECT COALESCE(SUM(max_marks), 0) AS s FROM competition_criteria WHERE competition_id = $1 AND ($2::int IS NULL OR criteria_id <> $2)',
    [compId, excludeId]
  );
  const total = money(Number(t.rows[0].s) + newMax);
  if (total > Number(c.max_marks)) {
    await safeRollback(client);
    res.status(409).json({
      status: 'error',
      message: `Criteria total would be ${total}, more than the competition maxMarks (${Number(c.max_marks)})`,
    });
    return null;
  }
  return c;
}

// ---------- POST /api/competitions/:id/criteria ----------
export async function addCriteria(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid competition id' });
  const { errors, v } = readCriteria(req.body || {}, { required: true });
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (!(await criteriaGuard(client, res, id, { newMax: v.max_marks }))) return;
    const ins = await client.query(
      'INSERT INTO competition_criteria (competition_id, criteria_name, max_marks) VALUES ($1, $2, $3) RETURNING criteria_id, criteria_name, max_marks',
      [id, v.criteria_name, v.max_marks]
    );
    await client.query('COMMIT');
    await writeAudit({
      action: 'ADD_COMPETITION_CRITERIA', entityType: 'competition', entityId: id,
      performedBy: req.user.id, newValue: v, ip: req.ip,
    });
    res.status(201).json({ status: 'success', message: 'Criteria added', data: formatCriteria(ins.rows[0]) });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- PUT /api/competitions/:id/criteria/:criteriaId ----------
export async function updateCriteria(req, res, next) {
  const id = parseId(req.params.id);
  const cid = parseId(req.params.criteriaId);
  if (!id || !cid) return res.status(400).json({ status: 'error', message: 'Invalid id' });
  const { errors, v } = readCriteria(req.body || {}, { required: false });
  if (!errors.length && !Object.keys(v).length) errors.push('Send at least one field to change');
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const old = await client.query(
      'SELECT criteria_name, max_marks FROM competition_criteria WHERE criteria_id = $1 AND competition_id = $2 FOR UPDATE',
      [cid, id]
    );
    if (!old.rows[0]) {
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Criteria not found in this competition' });
    }
    if (!(await criteriaGuard(client, res, id, { excludeId: cid, newMax: v.max_marks ?? Number(old.rows[0].max_marks) }))) return;
    const cols = Object.keys(v);
    const upd = await client.query(
      `UPDATE competition_criteria SET ${cols.map((k, i) => `${k} = $${i + 3}`).join(', ')} WHERE criteria_id = $1 AND competition_id = $2 RETURNING criteria_id, criteria_name, max_marks`,
      [cid, id, ...cols.map((k) => v[k])]
    );
    await client.query('COMMIT');
    await writeAudit({
      action: 'UPDATE_COMPETITION_CRITERIA', entityType: 'competition', entityId: id, performedBy: req.user.id,
      oldValue: Object.fromEntries(cols.map((k) => [k, old.rows[0][k]])), newValue: v, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Criteria updated', data: formatCriteria(upd.rows[0]) });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- DELETE /api/competitions/:id/criteria/:criteriaId ----------
export async function deleteCriteria(req, res, next) {
  const id = parseId(req.params.id);
  const cid = parseId(req.params.criteriaId);
  if (!id || !cid) return res.status(400).json({ status: 'error', message: 'Invalid id' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (!(await criteriaGuard(client, res, id, { excludeId: cid, newMax: 0 }))) return;
    const del = await client.query(
      'DELETE FROM competition_criteria WHERE criteria_id = $1 AND competition_id = $2 RETURNING criteria_name, max_marks',
      [cid, id]
    );
    if (!del.rows[0]) {
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Criteria not found in this competition' });
    }
    await client.query('COMMIT');
    await writeAudit({
      action: 'DELETE_COMPETITION_CRITERIA', entityType: 'competition', entityId: id,
      performedBy: req.user.id, oldValue: del.rows[0], ip: req.ip,
    });
    res.json({ status: 'success', message: 'Criteria removed' });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}
