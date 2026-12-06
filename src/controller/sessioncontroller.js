import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate } from '../utils/helper.js';

const format = (r) => ({
  id: r.session_id,
  name: r.session_name,
  startDate: r.start_date,
  endDate: r.end_date,
  status: r.status,
});

const FIELDS = 'session_id, session_name, start_date, end_date, status';

// POST /api/sessions
// Only ONE session can be Active. If one is already Active, the new one is saved as
// "Closed" (not running yet) and you switch to it later with PATCH /api/sessions/:id/activate
export async function createSession(req, res, next) {
  try {
    const { sessionName, startDate, endDate } = req.body || {};
    const errors = [];

    const name = typeof sessionName === 'string' ? sessionName.trim() : '';
    if (name.length < 3 || name.length > 50) errors.push('sessionName must be 3 to 50 characters, like 2026-2027');
    if (!isValidDate(startDate)) errors.push('startDate must be a real date like 2026-04-01');
    if (!isValidDate(endDate)) errors.push('endDate must be a real date like 2027-03-31');
    if (errors.length === 0 && endDate <= startDate) errors.push('endDate must be after startDate');
    if (errors.length) {
      return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    }

    const active = await pool.query("SELECT 1 FROM academic_session WHERE status = 'Active'");
    const status = active.rowCount > 0 ? 'Closed' : 'Active';

    const { rows } = await pool.query(
      `INSERT INTO academic_session (session_name, start_date, end_date, status)
       VALUES ($1, $2, $3, $4)
       RETURNING ${FIELDS}`,
      [name, startDate, endDate, status]
    );

    await writeAudit({
      action: 'CREATE_SESSION',
      entityType: 'academic_session',
      entityId: rows[0].session_id,
      performedBy: req.user.id,
      newValue: { name, startDate, endDate, status },
      ip: req.ip,
    });

    res.status(201).json({
      status: 'success',
      message:
        status === 'Active'
          ? 'Session created and is now the Active session'
          : 'Session created (not active yet, because another session is Active)',
      data: format(rows[0]),
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/sessions
export async function listSessions(req, res, next) {
  try {
    const { rows } = await pool.query(`SELECT ${FIELDS} FROM academic_session ORDER BY start_date DESC`);
    res.json({ status: 'success', data: rows.map(format) });
  } catch (err) {
    next(err);
  }
}

// GET /api/sessions/active
export async function getActiveSession(req, res, next) {
  try {
    const { rows } = await pool.query(`SELECT ${FIELDS} FROM academic_session WHERE status = 'Active'`);
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'No active session' });
    res.json({ status: 'success', data: format(rows[0]) });
  } catch (err) {
    next(err);
  }
}

// PATCH /api/sessions/:id/activate   (closes the current Active session, activates this one)
export async function activateSession(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid session id' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const target = await client.query('SELECT session_id FROM academic_session WHERE session_id = $1 FOR UPDATE', [id]);
    if (!target.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Session not found' });
    }

    const closed = await client.query(
      "UPDATE academic_session SET status = 'Closed' WHERE status = 'Active' AND session_id <> $1 RETURNING session_id",
      [id]
    );
    const { rows } = await client.query(
      `UPDATE academic_session SET status = 'Active' WHERE session_id = $1 RETURNING ${FIELDS}`,
      [id]
    );
    await client.query('COMMIT');

    await writeAudit({
      action: 'ACTIVATE_SESSION',
      entityType: 'academic_session',
      entityId: id,
      performedBy: req.user.id,
      oldValue: { previousActiveSessionId: closed.rows[0] ? closed.rows[0].session_id : null },
      newValue: { status: 'Active' },
      ip: req.ip,
    });

    res.json({ status: 'success', message: 'Session is now Active', data: format(rows[0]) });
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore */
    }
    next(err);
  } finally {
    client.release();
  }
}

// PATCH /api/sessions/:id/close
export async function closeSession(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid session id' });

    const { rows } = await pool.query(
      `UPDATE academic_session SET status = 'Closed' WHERE session_id = $1 RETURNING ${FIELDS}`,
      [id]
    );
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Session not found' });

    await writeAudit({
      action: 'CLOSE_SESSION',
      entityType: 'academic_session',
      entityId: id,
      performedBy: req.user.id,
      newValue: { status: 'Closed' },
      ip: req.ip,
    });

    res.json({ status: 'success', message: 'Session closed', data: format(rows[0]) });
  } catch (err) {
    next(err);
  }
}