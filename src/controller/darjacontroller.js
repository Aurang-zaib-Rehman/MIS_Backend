import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId } from '../utils/helper.js';

const format = (r) => ({
  id: r.darja_id,
  departmentId: r.department_id,
  departmentName: r.department_name,
  name: r.darja_name,
  levelOrder: r.level_order,
});

const isPosInt = (n, max) => Number.isInteger(n) && n > 0 && n <= max;

function validate(body, partial) {
  const errors = [];
  const v = {};

  if (!partial) {
    if (body.departmentId === undefined) errors.push('departmentId is required');
    if (body.darjaName === undefined) errors.push('darjaName is required');
    if (body.levelOrder === undefined) errors.push('levelOrder is required');
  }
  if (body.departmentId !== undefined) {
    if (!isPosInt(body.departmentId, 2147483647)) errors.push('departmentId must be a whole number');
    else v.department_id = body.departmentId;
  }
  if (body.darjaName !== undefined) {
    const s = typeof body.darjaName === 'string' ? body.darjaName.trim() : '';
    if (s.length < 1 || s.length > 100) errors.push('darjaName must be 1 to 100 characters');
    else v.darja_name = s;
  }
  if (body.levelOrder !== undefined) {
    if (!isPosInt(body.levelOrder, 99)) errors.push('levelOrder must be a whole number from 1 to 99');
    else v.level_order = body.levelOrder;
  }
  return { errors, v };
}

const SELECT_JOINED = `
  SELECT d.darja_id, d.department_id, dep.department_name, d.darja_name, d.level_order
    FROM darja d
    JOIN department dep ON dep.department_id = d.department_id`;

// POST /api/darjas
export async function createDarja(req, res, next) {
  try {
    const { errors, v } = validate(req.body || {}, false);
    if (errors.length) {
      return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    }

    const { rows } = await pool.query(
      `WITH ins AS (
         INSERT INTO darja (department_id, darja_name, level_order)
         VALUES ($1, $2, $3)
         RETURNING darja_id, department_id, darja_name, level_order
       )
       SELECT ins.*, dep.department_name
         FROM ins JOIN department dep ON dep.department_id = ins.department_id`,
      [v.department_id, v.darja_name, v.level_order]
    );

    await writeAudit({
      action: 'CREATE_DARJA',
      entityType: 'darja',
      entityId: rows[0].darja_id,
      performedBy: req.user.id,
      newValue: { name: rows[0].darja_name, departmentId: rows[0].department_id, levelOrder: rows[0].level_order },
      ip: req.ip,
    });

    res.status(201).json({ status: 'success', message: 'Darja created', data: format(rows[0]) });
  } catch (err) {
    if (err.code === '23503') {
      return res.status(404).json({ status: 'error', message: 'Department not found' });
    }
    next(err);
  }
}

// GET /api/darjas?departmentId=1
export async function listDarjas(req, res, next) {
  try {
    let departmentId = null;
    if (req.query.departmentId !== undefined) {
      departmentId = parseId(req.query.departmentId);
      if (!departmentId) return res.status(400).json({ status: 'error', message: 'Invalid departmentId' });
    }

    const { rows } = await pool.query(
      `${SELECT_JOINED}
        WHERE ($1::int IS NULL OR d.department_id = $1)
        ORDER BY dep.department_name, d.level_order, d.darja_name`,
      [departmentId]
    );
    res.json({ status: 'success', data: rows.map(format) });
  } catch (err) {
    next(err);
  }
}

// PUT /api/darjas/:id   (you can change darjaName and levelOrder)
export async function updateDarja(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid darja id' });

    const body = req.body || {};
    if (body.departmentId !== undefined) {
      return res.status(400).json({ status: 'error', message: 'A darja cannot be moved to another department' });
    }
    const { errors, v } = validate(body, true);
    if (errors.length) {
      return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    }
    const columns = Object.keys(v);
    if (columns.length === 0) {
      return res.status(400).json({ status: 'error', message: 'No fields to update' });
    }

    // column names come from our own validated list above, never from the user
    const setSql = columns.map((c, i) => `${c} = $${i + 2}`).join(', ');
    const { rows } = await pool.query(
      `WITH upd AS (
         UPDATE darja SET ${setSql} WHERE darja_id = $1
         RETURNING darja_id, department_id, darja_name, level_order
       )
       SELECT upd.*, dep.department_name
         FROM upd JOIN department dep ON dep.department_id = upd.department_id`,
      [id, ...columns.map((c) => v[c])]
    );
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Darja not found' });

    await writeAudit({
      action: 'UPDATE_DARJA',
      entityType: 'darja',
      entityId: id,
      performedBy: req.user.id,
      newValue: v,
      ip: req.ip,
    });

    res.json({ status: 'success', message: 'Darja updated', data: format(rows[0]) });
  } catch (err) {
    next(err);
  }
}