import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate, getPagination } from '../utils/helper.js';

const STATUSES = ['Upcoming', 'Ongoing', 'Completed', 'Published'];
const POLICIES = ['Average', 'Sum', 'Highest'];
const ROLES = ['Head', 'Panel'];
const money = (n) => Math.round(Number(n) * 100) / 100;
const isMarks = (a) => typeof a === 'number' && Number.isFinite(a) && a > 0 && a <= 99999 && Math.abs(Math.round(a * 100) - a * 100) < 1e-6;
const wholeId = (x) => (Number.isInteger(x) && x > 0 && x <= 2147483647 ? x : null);

async function rollback(client) {
  try {
    await client.query('ROLLBACK');
  } catch {
    /* ignore */
  }
}

// ---------- shared loaders / formatters ----------
const SELECT_C = `
  SELECT c.competition_id, c.title, c.competition_date, c.level_category, c.max_marks, c.scoring_policy, c.status,
         COALESCE((SELECT SUM(k.max_marks) FROM competition_criteria k WHERE k.competition_id = c.competition_id), 0) AS criteria_total,
         (SELECT COUNT(*)::int FROM competition_judge j WHERE j.competition_id = c.competition_id) AS judges_count,
         (SELECT COUNT(*)::int FROM competition_participation p WHERE p.competition_id = c.competition_id AND p.status <> 'Withdrawn') AS participants_count
    FROM competition c`;

export const formatCompetition = (r) => ({
  id: r.competition_id,
  title: r.title,
  date: r.competition_date,
  levelCategory: r.level_category,
  maxMarks: Number(r.max_marks),
  scoringPolicy: r.scoring_policy,
  status: r.status,
  criteriaTotal: Number(r.criteria_total),
  judgesCount: r.judges_count,
  participantsCount: r.participants_count,
});

const formatCriteria = (r) => ({ id: r.criteria_id, criteriaName: r.criteria_name, maxMarks: Number(r.max_marks) });
const formatJudge = (r) => ({
  id: r.judge_assignment_id,
  role: r.role,
  assignedDate: r.assigned_date,
  staff: { id: r.staff_id, fullName: r.full_name, designation: r.designation },
});
const formatParticipant = (r) => ({
  id: r.participation_id,
  student: { id: r.student_id, admissionNo: r.admission_no, fullName: r.full_name },
  groupName: r.group_name,
  status: r.status,
  finalScore: r.final_score === null ? null : Number(r.final_score),
  position: r.position_secured,
  remarks: r.remarks,
});

const CRITERIA_SQL = 'SELECT criteria_id, criteria_name, max_marks FROM competition_criteria WHERE competition_id = $1 ORDER BY criteria_id';
const JUDGES_SQL = `SELECT j.judge_assignment_id, j.role, j.assigned_date, s.staff_id, s.full_name, s.designation
                      FROM competition_judge j JOIN staff s ON s.staff_id = j.staff_id WHERE j.competition_id = $1 ORDER BY j.role, s.full_name`;
const PARTICIPANTS_SQL = `SELECT p.participation_id, p.group_name, p.status, p.final_score, p.position_secured, p.remarks, s.student_id, s.admission_no, s.full_name
                            FROM competition_participation p JOIN student s ON s.student_id = p.student_id
                           WHERE p.competition_id = $1 ORDER BY s.admission_no`;

// Locks the competition row and returns it, or sends 404 and returns null
async function lockCompetition(client, res, id) {
  const r = await client.query('SELECT * FROM competition WHERE competition_id = $1 FOR UPDATE', [id]);
  if (!r.rows[0]) {
    await client.query('ROLLBACK');
    res.status(404).json({ status: 'error', message: 'Competition not found' });
    return null;
  }
  return r.rows[0];
}

function readFields(b, { required }) {
  const errors = [];
  const v = {};
  if (b.title !== undefined || required) {
    if (typeof b.title !== 'string' || b.title.trim().length < 3 || b.title.trim().length > 200) errors.push('title is required (3 to 200 characters)');
    else v.title = b.title.trim();
  }
  if (b.competitionDate !== undefined || required) {
    if (!isValidDate(b.competitionDate)) errors.push('competitionDate must be a real date like 2027-01-15');
    else v.competition_date = b.competitionDate;
  }
  if (b.maxMarks !== undefined || required) {
    if (!isMarks(b.maxMarks)) errors.push('maxMarks must be a number above 0 (up to 2 decimals)');
    else v.max_marks = b.maxMarks;
  }
  if (b.scoringPolicy !== undefined) {
    if (!POLICIES.includes(b.scoringPolicy)) errors.push(`scoringPolicy must be one of: ${POLICIES.join(', ')}`);
    else v.scoring_policy = b.scoringPolicy;
  }
  if (b.levelCategory !== undefined) {
    if (b.levelCategory === null || b.levelCategory === '') v.level_category = null;
    else if (typeof b.levelCategory !== 'string' || b.levelCategory.trim().length > 50) errors.push('levelCategory must be text up to 50 characters');
    else v.level_category = b.levelCategory.trim();
  }
  return { errors, v };
}

// ---------- POST /api/competitions ----------
// body: { title, competitionDate, maxMarks, scoringPolicy (Average / Sum / Highest, default Average), levelCategory (optional) }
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
    if (status !== null && !STATUSES.includes(status)) return res.status(400).json({ status: 'error', message: `status must be one of: ${STATUSES.join(', ')}` });
    for (const key of ['fromDate', 'toDate']) {
      if (req.query[key] !== undefined && !isValidDate(req.query[key])) {
        return res.status(400).json({ status: 'error', message: `${key} must be a real date like 2027-01-01` });
      }
    }
    const where = `WHERE ($1::text IS NULL OR c.status = $1) AND ($2::date IS NULL OR c.competition_date >= $2) AND ($3::date IS NULL OR c.competition_date <= $3)`;
    const params = [status, req.query.fromDate ?? null, req.query.toDate ?? null];
    const total = await pool.query(`SELECT COUNT(*)::int AS n FROM competition c ${where}`, params);
    const { rows } = await pool.query(`${SELECT_C} ${where} ORDER BY c.competition_date DESC, c.competition_id DESC LIMIT $4 OFFSET $5`, [...params, limit, offset]);
    res.json({
      status: 'success',
      data: rows.map(formatCompetition),
      pagination: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/competitions/:id  (with criteria, judges and participants) ----------
export async function getCompetition(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid competition id' });
    const { rows } = await pool.query(`${SELECT_C} WHERE c.competition_id = $1`, [id]);
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Competition not found' });
    const [cr, ju, pa] = await Promise.all([pool.query(CRITERIA_SQL, [id]), pool.query(JUDGES_SQL, [id]), pool.query(PARTICIPANTS_SQL, [id])]);
    res.json({
      status: 'success',
      data: { ...formatCompetition(rows[0]), criteria: cr.rows.map(formatCriteria), judges: ju.rows.map(formatJudge), participants: pa.rows.map(formatParticipant) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- PUT /api/competitions/:id  (send only what changes; only while Upcoming) ----------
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
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Only an Upcoming competition can be changed. This one is ${c.status}` });
    }
    if (v.max_marks !== undefined) {
      const t = await client.query('SELECT COALESCE(SUM(max_marks), 0) AS s FROM competition_criteria WHERE competition_id = $1', [id]);
      if (v.max_marks < Number(t.rows[0].s)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ status: 'error', message: `maxMarks cannot be below the criteria total (${money(t.rows[0].s)})` });
      }
    }
    const cols = Object.keys(v);
    await client.query(`UPDATE competition SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE competition_id = $1`, [id, ...cols.map((k) => v[k])]);
    const out = await client.query(`${SELECT_C} WHERE c.competition_id = $1`, [id]);
    await client.query('COMMIT');
    await writeAudit({
      action: 'UPDATE_COMPETITION', entityType: 'competition', entityId: id, performedBy: req.user.id,
      oldValue: Object.fromEntries(cols.map((k) => [k, c[k]])), newValue: v, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Competition updated', data: formatCompetition(out.rows[0]) });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// =============== Criteria (only while Upcoming) ===============

function readCriteria(b, { required }) {
  const errors = [];
  const v = {};
  if (b.criteriaName !== undefined || required) {
    if (typeof b.criteriaName !== 'string' || b.criteriaName.trim().length < 2 || b.criteriaName.trim().length > 100) errors.push('criteriaName is required (2 to 100 characters)');
    else v.criteria_name = b.criteriaName.trim();
  }
  if (b.maxMarks !== undefined || required) {
    if (!isMarks(b.maxMarks)) errors.push('maxMarks must be a number above 0 (up to 2 decimals)');
    else v.max_marks = b.maxMarks;
  }
  return { errors, v };
}

// Checks the competition is Upcoming and that the criteria total stays within maxMarks.
async function criteriaGuard(client, res, compId, { excludeId = null, newMax = 0 }) {
  const c = await lockCompetition(client, res, compId);
  if (!c) return null;
  if (c.status !== 'Upcoming') {
    await client.query('ROLLBACK');
    res.status(409).json({ status: 'error', message: `Criteria can only be changed while the competition is Upcoming. This one is ${c.status}` });
    return null;
  }
  const t = await client.query('SELECT COALESCE(SUM(max_marks), 0) AS s FROM competition_criteria WHERE competition_id = $1 AND ($2::int IS NULL OR criteria_id <> $2)', [compId, excludeId]);
  const total = money(Number(t.rows[0].s) + newMax);
  if (total > Number(c.max_marks)) {
    await client.query('ROLLBACK');
    res.status(409).json({ status: 'error', message: `Criteria total would be ${total}, more than the competition maxMarks (${Number(c.max_marks)})` });
    return null;
  }
  return c;
}

// ---------- POST /api/competitions/:id/criteria ----------
// body: { criteriaName, maxMarks }. All criteria together must add up to the competition maxMarks before it can start.
export async function addCriteria(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid competition id' });
  const { errors, v } = readCriteria(req.body || {}, { required: true });
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (!(await criteriaGuard(client, res, id, { newMax: v.max_marks }))) return;
    const ins = await client.query('INSERT INTO competition_criteria (competition_id, criteria_name, max_marks) VALUES ($1, $2, $3) RETURNING criteria_id, criteria_name, max_marks', [id, v.criteria_name, v.max_marks]);
    await client.query('COMMIT');
    await writeAudit({ action: 'ADD_COMPETITION_CRITERIA', entityType: 'competition', entityId: id, performedBy: req.user.id, newValue: v, ip: req.ip });
    res.status(201).json({ status: 'success', message: 'Criteria added', data: formatCriteria(ins.rows[0]) });
  } catch (err) {
    await rollback(client);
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
    const old = await client.query('SELECT criteria_name, max_marks FROM competition_criteria WHERE criteria_id = $1 AND competition_id = $2 FOR UPDATE', [cid, id]);
    if (!old.rows[0]) {
      await client.query('ROLLBACK');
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
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- DELETE /api/competitions/:id/criteria/:criteriaId  (only while Upcoming, nothing is marked yet) ----------
export async function deleteCriteria(req, res, next) {
  const id = parseId(req.params.id);
  const cid = parseId(req.params.criteriaId);
  if (!id || !cid) return res.status(400).json({ status: 'error', message: 'Invalid id' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (!(await criteriaGuard(client, res, id, { excludeId: cid, newMax: 0 }))) return;
    const del = await client.query('DELETE FROM competition_criteria WHERE criteria_id = $1 AND competition_id = $2 RETURNING criteria_name, max_marks', [cid, id]);
    if (!del.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Criteria not found in this competition' });
    }
    await client.query('COMMIT');
    await writeAudit({ action: 'DELETE_COMPETITION_CRITERIA', entityType: 'competition', entityId: id, performedBy: req.user.id, oldValue: del.rows[0], ip: req.ip });
    res.json({ status: 'success', message: 'Criteria removed' });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// =============== Judges (only while Upcoming) ===============

// ---------- POST /api/competitions/:id/judges ----------
// body: { staffId, role (Head or Panel, default Panel) }. Only one Head judge per competition. The staff member must be Active.
export async function addJudge(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid competition id' });
  const b = req.body || {};
  const errors = [];
  const staffId = wholeId(b.staffId);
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
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Judges can only be changed while the competition is Upcoming. This one is ${c.status}` });
    }
    const s = await client.query('SELECT staff_id, status FROM staff WHERE staff_id = $1', [staffId]);
    if (!s.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Staff not found' });
    }
    if (s.rows[0].status !== 'Active') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Only an Active staff member can be a judge. This one is ${s.rows[0].status}` });
    }
    if (role === 'Head') {
      const h = await client.query("SELECT 1 FROM competition_judge WHERE competition_id = $1 AND role = 'Head'", [id]);
      if (h.rows[0]) {
        await client.query('ROLLBACK');
        return res.status(409).json({ status: 'error', message: 'This competition already has a Head judge' });
      }
    }
    const dup = await client.query('SELECT 1 FROM competition_judge WHERE competition_id = $1 AND staff_id = $2', [id, staffId]);
    if (dup.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'This staff member is already a judge of this competition' });
    }
    const ins = await client.query('INSERT INTO competition_judge (competition_id, staff_id, role) VALUES ($1, $2, $3) RETURNING judge_assignment_id', [id, staffId, role]);
    const out = await client.query(`${JUDGES_SQL.replace('WHERE j.competition_id = $1', 'WHERE j.judge_assignment_id = $1')}`, [ins.rows[0].judge_assignment_id]);
    await client.query('COMMIT');
    await writeAudit({ action: 'ADD_COMPETITION_JUDGE', entityType: 'competition', entityId: id, performedBy: req.user.id, newValue: { staffId, role }, ip: req.ip });
    res.status(201).json({ status: 'success', message: 'Judge added', data: formatJudge(out.rows[0]) });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- DELETE /api/competitions/:id/judges/:judgeId  (only while Upcoming) ----------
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
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Judges can only be changed while the competition is Upcoming. This one is ${c.status}` });
    }
    const del = await client.query('DELETE FROM competition_judge WHERE judge_assignment_id = $1 AND competition_id = $2 RETURNING staff_id, role', [jid, id]);
    if (!del.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Judge not found in this competition' });
    }
    await client.query('COMMIT');
    await writeAudit({ action: 'REMOVE_COMPETITION_JUDGE', entityType: 'competition', entityId: id, performedBy: req.user.id, oldValue: del.rows[0], ip: req.ip });
    res.json({ status: 'success', message: 'Judge removed' });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// =============== Participants ===============

// ---------- POST /api/competitions/:id/participants ----------
// body: { studentIds: [1, 2, 3], groupName (optional, for all of them) }
// Students must be Active. Works while the competition is Upcoming or Ongoing. All or nothing.
export async function addParticipants(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid competition id' });
  const b = req.body || {};
  const errors = [];
  if (!Array.isArray(b.studentIds) || b.studentIds.length < 1 || b.studentIds.length > 200) errors.push('studentIds must be a list of 1 to 200 student ids');
  else if (!b.studentIds.every((x) => wholeId(x))) errors.push('Every studentId must be a whole number');
  else if (new Set(b.studentIds).size !== b.studentIds.length) errors.push('studentIds has a repeated id');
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
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Students can only be added while the competition is Upcoming or Ongoing. This one is ${c.status}` });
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
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'Some students cannot be added. Nothing was saved', errors: problems });
    }
    for (const sid of b.studentIds) {
      await client.query('INSERT INTO competition_participation (competition_id, student_id, group_name) VALUES ($1, $2, $3)', [id, sid, groupName]);
    }
    const out = await client.query(PARTICIPANTS_SQL, [id]);
    await client.query('COMMIT');
    await writeAudit({ action: 'ADD_COMPETITION_PARTICIPANTS', entityType: 'competition', entityId: id, performedBy: req.user.id, newValue: { studentIds: b.studentIds, groupName }, ip: req.ip });
    res.status(201).json({ status: 'success', message: `${b.studentIds.length} students added`, data: out.rows.map(formatParticipant) });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- PATCH /api/competitions/:id/participants/:participationId/withdraw ----------
// body: { reason }. Not possible after the competition is Published. A withdrawn student cannot be added again.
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
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'The results are already Published. A student cannot be withdrawn now' });
    }
    const p = await client.query('SELECT status FROM competition_participation WHERE participation_id = $1 AND competition_id = $2 FOR UPDATE', [pid, id]);
    if (!p.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Participant not found in this competition' });
    }
    if (p.rows[0].status === 'Withdrawn') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'This student is already withdrawn' });
    }
    await client.query("UPDATE competition_participation SET status = 'Withdrawn', remarks = $3 WHERE participation_id = $1 AND competition_id = $2", [pid, id, reason]);
    const out = await client.query(`${PARTICIPANTS_SQL.replace('WHERE p.competition_id = $1', 'WHERE p.participation_id = $1')}`, [pid]);
    await client.query('COMMIT');
    await writeAudit({
      action: 'WITHDRAW_COMPETITION_PARTICIPANT', entityType: 'competition_participation', entityId: pid, performedBy: req.user.id,
      oldValue: { status: p.rows[0].status }, newValue: { status: 'Withdrawn', reason }, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Student withdrawn', data: formatParticipant(out.rows[0]) });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// =============== Start ===============

// ---------- PATCH /api/competitions/:id/start ----------
// Upcoming -> Ongoing. Needs: criteria adding up to maxMarks, at least 1 judge, at least 1 registered student.
// After this, criteria and judges are locked and the judges can start giving marks.
export async function startCompetition(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid competition id' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const c = await lockCompetition(client, res, id);
    if (!c) return;
    if (c.status !== 'Upcoming') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Only an Upcoming competition can be started. This one is ${c.status}` });
    }
    const t = await client.query('SELECT COALESCE(SUM(max_marks), 0) AS s FROM competition_criteria WHERE competition_id = $1', [id]);
    const j = await client.query('SELECT COUNT(*)::int AS n FROM competition_judge WHERE competition_id = $1', [id]);
    const p = await client.query("SELECT COUNT(*)::int AS n FROM competition_participation WHERE competition_id = $1 AND status = 'Registered'", [id]);
    const problems = [];
    if (money(t.rows[0].s) !== Number(c.max_marks)) problems.push(`Criteria total is ${money(t.rows[0].s)} but maxMarks is ${Number(c.max_marks)}. They must be equal`);
    if (j.rows[0].n < 1) problems.push('Add at least one judge');
    if (p.rows[0].n < 1) problems.push('Add at least one student');
    if (problems.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'The competition is not ready to start', errors: problems });
    }
    await client.query("UPDATE competition SET status = 'Ongoing' WHERE competition_id = $1", [id]);
    const out = await client.query(`${SELECT_C} WHERE c.competition_id = $1`, [id]);
    await client.query('COMMIT');
    await writeAudit({ action: 'START_COMPETITION', entityType: 'competition', entityId: id, performedBy: req.user.id, oldValue: { status: 'Upcoming' }, newValue: { status: 'Ongoing' }, ip: req.ip });
    res.json({ status: 'success', message: 'Competition started. Judges can now give marks', data: formatCompetition(out.rows[0]) });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}