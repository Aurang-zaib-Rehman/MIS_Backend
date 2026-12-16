import pool from '../../config/db.js';
import { writeAudit } from '../../audit/audit.js';
import { safeRollback } from '../../utils/dbTransaction.js';
import { parseId, isPositiveIntId } from '../../utils/helper.js';
import {
  ROLES,
  JUDGES_SQL,
  PARTICIPANTS_SQL,
  formatJudge,
  formatParticipant,
  lockCompetition,
} from './competitionHelpers.js';

// ---------- POST /api/competitions/:id/judges ----------
export async function addJudge(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid competition id' });
  const b = req.body || {};
  const errors = [];
  const staffId = isPositiveIntId(b.staffId) ? b.staffId : null;
  if (!staffId) errors.push('staffId is required (whole number)');
  if (b.role !== undefined && !ROLES.includes(b.role)) errors.push(`role must be one of: ${ROLES.join(', ')}`);
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
  const role = b.role ?? 'Panel';

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const c = await lockCompetition(client, res, id);
    if (!c) return;
    if (c.status !== 'Upcoming') {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: `Judges can only be changed while the competition is Upcoming. This one is ${c.status}` });
    }
    const s = await client.query('SELECT staff_id, status FROM staff WHERE staff_id = $1', [staffId]);
    if (!s.rows[0]) {
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Staff not found' });
    }
    if (s.rows[0].status !== 'Active') {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: `Only an Active staff member can be a judge. This one is ${s.rows[0].status}` });
    }
    if (role === 'Head') {
      const h = await client.query("SELECT 1 FROM competition_judge WHERE competition_id = $1 AND role = 'Head'", [id]);
      if (h.rows[0]) {
        await safeRollback(client);
        return res.status(409).json({ status: 'error', message: 'This competition already has a Head judge' });
      }
    }
    const dup = await client.query('SELECT 1 FROM competition_judge WHERE competition_id = $1 AND staff_id = $2', [id, staffId]);
    if (dup.rows[0]) {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: 'This staff member is already a judge of this competition' });
    }
    const ins = await client.query(
      'INSERT INTO competition_judge (competition_id, staff_id, role) VALUES ($1, $2, $3) RETURNING judge_assignment_id',
      [id, staffId, role]
    );
    const out = await client.query(
      `${JUDGES_SQL.replace('WHERE j.competition_id = $1', 'WHERE j.judge_assignment_id = $1')}`,
      [ins.rows[0].judge_assignment_id]
    );
    await client.query('COMMIT');
    await writeAudit({
      action: 'ADD_COMPETITION_JUDGE', entityType: 'competition', entityId: id,
      performedBy: req.user.id, newValue: { staffId, role }, ip: req.ip,
    });
    res.status(201).json({ status: 'success', message: 'Judge added', data: formatJudge(out.rows[0]) });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- DELETE /api/competitions/:id/judges/:judgeId ----------
export async function removeJudge(req, res, next) {
  const id = parseId(req.params.id);
  const jid = parseId(req.params.judgeId);
  if (!id || !jid) return res.status(400).json({ status: 'error', message: 'Invalid id' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const c = await lockCompetition(client, res, id);
    if (!c) return;
    if (c.status !== 'Upcoming') {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: `Judges can only be changed while the competition is Upcoming. This one is ${c.status}` });
    }
    const del = await client.query(
      'DELETE FROM competition_judge WHERE judge_assignment_id = $1 AND competition_id = $2 RETURNING staff_id, role',
      [jid, id]
    );
    if (!del.rows[0]) {
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Judge not found in this competition' });
    }
    await client.query('COMMIT');
    await writeAudit({
      action: 'REMOVE_COMPETITION_JUDGE', entityType: 'competition', entityId: id,
      performedBy: req.user.id, oldValue: del.rows[0], ip: req.ip,
    });
    res.json({ status: 'success', message: 'Judge removed' });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- POST /api/competitions/:id/participants ----------
export async function addParticipants(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid competition id' });
  const b = req.body || {};
  const errors = [];
  if (!Array.isArray(b.studentIds) || b.studentIds.length < 1 || b.studentIds.length > 200) {
    errors.push('studentIds must be a list of 1 to 200 student ids');
  } else if (!b.studentIds.every((x) => isPositiveIntId(x))) {
    errors.push('Every studentId must be a whole number');
  } else if (new Set(b.studentIds).size !== b.studentIds.length) {
    errors.push('studentIds has a repeated id');
  }
  let groupName = null;
  if (b.groupName !== undefined && b.groupName !== null && b.groupName !== '') {
    if (typeof b.groupName !== 'string' || b.groupName.trim().length > 50) errors.push('groupName must be text up to 50 characters');
    else groupName = b.groupName.trim();
  }
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const c = await lockCompetition(client, res, id);
    if (!c) return;
    if (c.status !== 'Upcoming' && c.status !== 'Ongoing') {
      await safeRollback(client);
      return res.status(409).json({
        status: 'error',
        message: `Students can only be added while the competition is Upcoming or Ongoing. This one is ${c.status}`,
      });
    }
    const st = await client.query('SELECT student_id, status FROM student WHERE student_id = ANY($1::int[])', [b.studentIds]);
    const sm = new Map(st.rows.map((s) => [s.student_id, s.status]));
    const ex = await client.query('SELECT student_id, status FROM competition_participation WHERE competition_id = $1 AND student_id = ANY($2::int[])', [id, b.studentIds]);
    const em = new Map(ex.rows.map((s) => [s.student_id, s.status]));
    const problems = [];
    for (const sid of b.studentIds) {
      if (!sm.has(sid)) problems.push(`Student ${sid} not found`);
      else if (sm.get(sid) !== 'Active') problems.push(`Student ${sid} is ${sm.get(sid)}. Only Active students can join`);
      else if (em.has(sid)) problems.push(`Student ${sid} is already in this competition (${em.get(sid)})`);
    }
    if (problems.length) {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: 'Some students cannot be added. Nothing was saved', errors: problems });
    }
    for (const sid of b.studentIds) {
      await client.query('INSERT INTO competition_participation (competition_id, student_id, group_name) VALUES ($1, $2, $3)', [id, sid, groupName]);
    }
    const out = await client.query(PARTICIPANTS_SQL, [id]);
    await client.query('COMMIT');
    await writeAudit({
      action: 'ADD_COMPETITION_PARTICIPANTS', entityType: 'competition', entityId: id,
      performedBy: req.user.id, newValue: { studentIds: b.studentIds, groupName }, ip: req.ip,
    });
    res.status(201).json({ status: 'success', message: `${b.studentIds.length} students added`, data: out.rows.map(formatParticipant) });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- PATCH /api/competitions/:id/participants/:participationId/withdraw ----------
export async function withdrawParticipant(req, res, next) {
  const id = parseId(req.params.id);
  const pid = parseId(req.params.participationId);
  if (!id || !pid) return res.status(400).json({ status: 'error', message: 'Invalid id' });
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (reason.length < 5 || reason.length > 300) {
    return res.status(400).json({ status: 'error', message: 'Validation failed', errors: ['reason is required (5 to 300 characters)'] });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const c = await lockCompetition(client, res, id);
    if (!c) return;
    if (c.status === 'Published') {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: 'The results are already Published. A student cannot be withdrawn now' });
    }
    const p = await client.query(
      'SELECT status FROM competition_participation WHERE participation_id = $1 AND competition_id = $2 FOR UPDATE',
      [pid, id]
    );
    if (!p.rows[0]) {
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Participant not found in this competition' });
    }
    if (p.rows[0].status === 'Withdrawn') {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: 'This student is already withdrawn' });
    }
    await client.query(
      "UPDATE competition_participation SET status = 'Withdrawn', remarks = $3 WHERE participation_id = $1 AND competition_id = $2",
      [pid, id, reason]
    );
    const out = await client.query(
      `${PARTICIPANTS_SQL.replace('WHERE p.competition_id = $1', 'WHERE p.participation_id = $1')}`,
      [pid]
    );
    await client.query('COMMIT');
    await writeAudit({
      action: 'WITHDRAW_COMPETITION_PARTICIPANT', entityType: 'competition_participation', entityId: pid, performedBy: req.user.id,
      oldValue: { status: p.rows[0].status }, newValue: { status: 'Withdrawn', reason }, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Student withdrawn', data: formatParticipant(out.rows[0]) });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}
