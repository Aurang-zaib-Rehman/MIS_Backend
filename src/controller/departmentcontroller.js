import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId } from '../utils/helper.js';

const format = (r) => ({
  id: r.department_id,
  name: r.department_name,
  description: r.description,
});

function validate(body, partial) {
  const errors = [];
  const v = {};

  if (!partial && body.departmentName === undefined) errors.push('departmentName is required');

  if (body.departmentName !== undefined) {
    const s = typeof body.departmentName === 'string' ? body.departmentName.trim() : '';
    if (s.length < 2 || s.length > 100) errors.push('departmentName must be 2 to 100 characters');
    else v.department_name = s;
  }

  if (body.description !== undefined) {
    if (body.description === null || body.description === '') {
      v.description = null;
    } else if (typeof body.description !== 'string' || body.description.trim().length > 500) {
      errors.push('description must be text up to 500 characters');
    } else {
      v.description = body.description.trim();
    }
  }
  return { errors, v };
}

// POST /api/departments
export async function createDepartment(req, res, next) {
  try {
    const { errors, v } = validate(req.body || {}, false);
    if (errors.length) {
      return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    }

    const { rows } = await pool.query(
      `INSERT INTO department (department_name, description)
       VALUES ($1, $2)
       RETURNING department_id, department_name, description`,
      [v.department_name, v.description ?? null]
    );

    await writeAudit({
      action: 'CREATE_DEPARTMENT',
      entityType: 'department',
      entityId: rows[0].department_id,
      performedBy: req.user.id,
      newValue: { name: rows[0].department_name },
      ip: req.ip,
    });

    res.status(201).json({ status: 'success', message: 'Department created', data: format(rows[0]) });
  } catch (err) {
    next(err);
  }
}

// GET /api/departments
export async function listDepartments(req, res, next) {
  try {
    const { rows } = await pool.query(
      'SELECT department_id, department_name, description FROM department ORDER BY department_name'
    );
    res.json({ status: 'success', data: rows.map(format) });
  } catch (err) {
    next(err);
  }
}

// PUT /api/departments/:id   (send only what you want to change)
export async function updateDepartment(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid department id' });

    const { errors, v } = validate(req.body || {}, true);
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
      `UPDATE department SET ${setSql} WHERE department_id = $1
       RETURNING department_id, department_name, description`,
      [id, ...columns.map((c) => v[c])]
    );
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Department not found' });

    await writeAudit({
      action: 'UPDATE_DEPARTMENT',
      entityType: 'department',
      entityId: id,
      performedBy: req.user.id,
      newValue: v,
      ip: req.ip,
    });

    res.json({ status: 'success', message: 'Department updated', data: format(rows[0]) });
  } catch (err) {
    next(err);
  }
}