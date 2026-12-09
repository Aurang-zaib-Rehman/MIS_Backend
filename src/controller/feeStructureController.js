import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate, getPagination } from '../utils/helper.js';

const isId = (n) => Number.isInteger(n) && n > 0 && n <= 2147483647;
const TODAY = "(now() AT TIME ZONE 'Asia/Karachi')::date";

const SELECT_FS = `
  SELECT f.structure_id, f.department_id, dep.department_name, f.darja_id, d.darja_name,
         f.amount, f.effective_from, f.effective_to, f.description,
         (f.effective_from <= ${TODAY} AND (f.effective_to IS NULL OR f.effective_to >= ${TODAY})) AS is_current
    FROM fee_structure f
    LEFT JOIN department dep ON dep.department_id = f.department_id
    LEFT JOIN darja d ON d.darja_id = f.darja_id`;

const format = (r) => ({
  id: r.structure_id,
  level: r.darja_id ? 'Darja' : 'Department',
  department: r.department_id ? { id: r.department_id, name: r.department_name } : null,
  darja: r.darja_id ? { id: r.darja_id, name: r.darja_name } : null,
  amount: Number(r.amount),
  effectiveFrom: r.effective_from,
  effectiveTo: r.effective_to,
  description: r.description,
  isCurrent: r.is_current,
});

async function fetchOne(db, id) {
  const { rows } = await db.query(`${SELECT_FS} WHERE f.structure_id = $1`, [id]);
  return rows[0] ? format(rows[0]) : null;
}

// ---------- POST /api/fee-structures ----------
// body: { darjaId } OR { departmentId }, amount, effectiveFrom, effectiveTo (optional), description (optional)
// A darja fee is used first. If the darja has none, the department fee is used.
// To change a fee: end the old one and create a new one (the old fee stays as history).
export async function createStructure(req, res, next) {
  try {
    const b = req.body || {};
    const errors = [];
    const hasDarja = b.darjaId !== undefined && b.darjaId !== null;
    const hasDept = b.departmentId !== undefined && b.departmentId !== null;
    if (!hasDarja && !hasDept) errors.push('Send darjaId (fee for one darja) or departmentId (fee for the whole department)');
    if (hasDarja && hasDept) errors.push('Send only one of darjaId or departmentId');
    if (hasDarja && !isId(b.darjaId)) errors.push('darjaId must be a whole number');
    if (hasDept && !isId(b.departmentId)) errors.push('departmentId must be a whole number');
    if (typeof b.amount !== 'number' || !Number.isFinite(b.amount) || b.amount <= 0 || b.amount > 99999999.99 ||
        Math.abs(Math.round(b.amount * 100) - b.amount * 100) > 1e-6) {
      errors.push('amount must be a number above 0 (up to 2 decimals)');
    }
    if (!isValidDate(b.effectiveFrom)) errors.push('effectiveFrom must be a real date like 2026-04-01');
    if (b.effectiveTo !== undefined && b.effectiveTo !== null) {
      if (!isValidDate(b.effectiveTo)) errors.push('effectiveTo must be a real date like 2027-03-31');
      else if (isValidDate(b.effectiveFrom) && b.effectiveTo < b.effectiveFrom) errors.push('effectiveTo cannot be before effectiveFrom');
    }
    let description = null;
    if (b.description !== undefined && b.description !== null && b.description !== '') {
      if (typeof b.description !== 'string' || b.description.trim().length > 300) errors.push('description must be text up to 300 characters');
      else description = b.description.trim();
    }
    if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });

    let departmentId = hasDept ? b.departmentId : null;
    let darjaId = hasDarja ? b.darjaId : null;
    if (darjaId) {
      const d = await pool.query('SELECT department_id FROM darja WHERE darja_id = $1', [darjaId]);
      if (!d.rows[0]) return res.status(404).json({ status: 'error', message: 'Darja not found' });
      departmentId = d.rows[0].department_id;
    } else {
      const d = await pool.query('SELECT 1 FROM department WHERE department_id = $1', [departmentId]);
      if (!d.rows[0]) return res.status(404).json({ status: 'error', message: 'Department not found' });
    }

    // no two fees of the same level can cover the same dates
    const clash = await pool.query(
      `SELECT structure_id FROM fee_structure
        WHERE ((darja_id IS NOT NULL AND darja_id = $1) OR (darja_id IS NULL AND $1::int IS NULL AND department_id = $2))
          AND effective_from <= COALESCE($4::date, 'infinity'::date)
          AND COALESCE(effective_to, 'infinity'::date) >= $3::date
        LIMIT 1`,
      [darjaId, departmentId, b.effectiveFrom, b.effectiveTo ?? null]
    );
    if (clash.rows[0]) {
      return res.status(409).json({
        status: 'error',
        message: `Another fee (id ${clash.rows[0].structure_id}) already covers these dates. End it first (PATCH /api/fee-structures/${clash.rows[0].structure_id}/end)`,
      });
    }

    const ins = await pool.query(
      `INSERT INTO fee_structure (department_id, darja_id, amount, effective_from, effective_to, description)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING structure_id`,
      [departmentId, darjaId, b.amount, b.effectiveFrom, b.effectiveTo ?? null, description]
    );
    const data = await fetchOne(pool, ins.rows[0].structure_id);
    await writeAudit({
      action: 'CREATE_FEE_STRUCTURE', entityType: 'fee_structure', entityId: data.id, performedBy: req.user.id,
      newValue: { departmentId, darjaId, amount: b.amount, effectiveFrom: b.effectiveFrom, effectiveTo: b.effectiveTo ?? null }, ip: req.ip,
    });
    res.status(201).json({ status: 'success', message: 'Fee created', data });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/fee-structures?departmentId=&darjaId=&current=true&page=&limit= ----------
export async function listStructures(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const ids = {};
    for (const key of ['departmentId', 'darjaId']) {
      ids[key] = null;
      if (req.query[key] !== undefined) {
        ids[key] = parseId(req.query[key]);
        if (!ids[key]) return res.status(400).json({ status: 'error', message: `Invalid ${key}` });
      }
    }
    let current = null;
    if (req.query.current !== undefined) {
      if (!['true', 'false'].includes(req.query.current)) return res.status(400).json({ status: 'error', message: 'current must be true or false' });
      current = req.query.current === 'true';
    }
    const where = `
      WHERE ($1::int IS NULL OR f.department_id = $1)
        AND ($2::int IS NULL OR f.darja_id = $2)
        AND ($3::boolean IS NULL OR (f.effective_from <= ${TODAY} AND (f.effective_to IS NULL OR f.effective_to >= ${TODAY})) = $3)`;
    const params = [ids.departmentId, ids.darjaId, current];
    const total = await pool.query(`SELECT COUNT(*)::int AS n FROM fee_structure f ${where}`, params);
    const { rows } = await pool.query(
      `${SELECT_FS} ${where} ORDER BY f.effective_from DESC, f.structure_id DESC LIMIT $4 OFFSET $5`,
      [...params, limit, offset]
    );
    res.json({
      status: 'success',
      data: rows.map(format),
      pagination: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- PATCH /api/fee-structures/:id/end ----------   body: { effectiveTo }
export async function endStructure(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid fee id' });
    const to = req.body && req.body.effectiveTo;
    if (!isValidDate(to)) return res.status(400).json({ status: 'error', message: 'effectiveTo must be a real date like 2027-03-31' });

    const cur = await pool.query('SELECT effective_from, effective_to FROM fee_structure WHERE structure_id = $1', [id]);
    if (!cur.rows[0]) return res.status(404).json({ status: 'error', message: 'Fee not found' });
    if (to < cur.rows[0].effective_from) {
      return res.status(400).json({ status: 'error', message: `effectiveTo cannot be before the start date (${cur.rows[0].effective_from})` });
    }
    if (cur.rows[0].effective_to !== null && to >= cur.rows[0].effective_to) {
      return res.status(409).json({ status: 'error', message: `This fee already ends on ${cur.rows[0].effective_to}. You can only end it earlier` });
    }
    await pool.query('UPDATE fee_structure SET effective_to = $2 WHERE structure_id = $1', [id, to]);
    await writeAudit({
      action: 'END_FEE_STRUCTURE', entityType: 'fee_structure', entityId: id, performedBy: req.user.id,
      oldValue: { effectiveTo: cur.rows[0].effective_to }, newValue: { effectiveTo: to }, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Fee end date set', data: await fetchOne(pool, id) });
  } catch (err) {
    next(err);
  }
}