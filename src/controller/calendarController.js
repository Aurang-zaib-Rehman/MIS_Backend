import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate } from '../utils/helper.js';

const TYPES = ['Holiday', 'Exam', 'Competition', 'Event', 'Other'];
const TODAY = "(now() AT TIME ZONE 'Asia/Karachi')::date";

const SELECT_E = `
  SELECT e.event_id, e.title, e.description, e.start_date, e.end_date, e.event_type, e.session_id, s.session_name
    FROM academic_calendar_event e LEFT JOIN academic_session s ON s.session_id = e.session_id`;

export const formatEvent = (r) => ({
  id: r.event_id,
  title: r.title,
  description: r.description,
  startDate: r.start_date,
  endDate: r.end_date,
  eventType: r.event_type,
  session: r.session_id ? { id: r.session_id, name: r.session_name } : null,
});

function readFields(b, { required }) {
  const errors = [];
  const v = {};
  if (b.title !== undefined || required) {
    if (typeof b.title !== 'string' || b.title.trim().length < 3 || b.title.trim().length > 200) errors.push('title is required (3 to 200 characters)');
    else v.title = b.title.trim();
  }
  if (b.startDate !== undefined || required) {
    if (!isValidDate(b.startDate)) errors.push('startDate must be a real date like 2026-12-25');
    else v.start_date = b.startDate;
  }
  if (b.endDate !== undefined) {
    if (b.endDate === null) v.end_date = null;
    else if (!isValidDate(b.endDate)) errors.push('endDate must be a real date like 2026-12-27 (or null)');
    else v.end_date = b.endDate;
  }
  if (b.eventType !== undefined) {
    if (!TYPES.includes(b.eventType)) errors.push(`eventType must be one of: ${TYPES.join(', ')}`);
    else v.event_type = b.eventType;
  }
  if (b.description !== undefined) {
    if (b.description === null || b.description === '') v.description = null;
    else if (typeof b.description !== 'string' || b.description.trim().length > 1000) errors.push('description must be text up to 1000 characters');
    else v.description = b.description.trim();
  }
  if (b.sessionId !== undefined) {
    if (b.sessionId === null) v.session_id = null;
    else if (!Number.isInteger(b.sessionId) || b.sessionId < 1 || b.sessionId > 2147483647) errors.push('sessionId must be a whole number (or null)');
    else v.session_id = b.sessionId;
  }
  return { errors, v };
}

async function sessionMissing(v) {
  if (v.session_id) {
    const r = await pool.query('SELECT 1 FROM academic_session WHERE session_id = $1', [v.session_id]);
    return !r.rows[0];
  }
  return false;
}

// ---------- POST /api/calendar ----------
// body: { title, startDate, endDate (optional, for events of many days), eventType (default Event), description, sessionId }
export async function createEvent(req, res, next) {
  try {
    const { errors, v } = readFields(req.body || {}, { required: true });
    if (!errors.length && v.end_date && v.end_date < v.start_date) errors.push('endDate cannot be before startDate');
    if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    if (await sessionMissing(v)) return res.status(404).json({ status: 'error', message: 'Session not found' });
    const ins = await pool.query(
      `INSERT INTO academic_calendar_event (title, description, start_date, end_date, event_type, session_id, created_by)
       VALUES ($1, $2, $3, $4, COALESCE($5, 'Event'), $6, $7) RETURNING event_id`,
      [v.title, v.description ?? null, v.start_date, v.end_date ?? null, v.event_type ?? null, v.session_id ?? null, req.user.id]
    );
    const out = await pool.query(`${SELECT_E} WHERE e.event_id = $1`, [ins.rows[0].event_id]);
    await writeAudit({
      action: 'CREATE_CALENDAR_EVENT', entityType: 'academic_calendar_event', entityId: ins.rows[0].event_id, performedBy: req.user.id,
      newValue: { title: v.title, startDate: v.start_date, endDate: v.end_date ?? null, eventType: v.event_type ?? 'Event' }, ip: req.ip,
    });
    res.status(201).json({ status: 'success', message: 'Event added to the calendar', data: formatEvent(out.rows[0]) });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/calendar?month=2026-12 | fromDate=&toDate= ; type=&sessionId= ----------
// For everybody who is logged in. Shows every event that touches the period. Default = this month. Up to 366 days.
export async function listEvents(req, res, next) {
  try {
    let from = null;
    let to = null;
    if (req.query.month !== undefined) {
      const m = /^(\d{4})-(\d{2})$/.exec(String(req.query.month));
      if (!m || !isValidDate(`${m[1]}-${m[2]}-01`)) return res.status(400).json({ status: 'error', message: 'month must look like 2026-12' });
      from = `${m[1]}-${m[2]}-01`;
    }
    for (const key of ['fromDate', 'toDate']) {
      if (req.query[key] !== undefined && !isValidDate(req.query[key])) {
        return res.status(400).json({ status: 'error', message: `${key} must be a real date like 2026-12-01` });
      }
    }
    if (from && (req.query.fromDate !== undefined || req.query.toDate !== undefined)) {
      return res.status(400).json({ status: 'error', message: 'Use either month, or fromDate and toDate' });
    }
    const type = req.query.type ?? null;
    if (type !== null && !TYPES.includes(type)) return res.status(400).json({ status: 'error', message: `type must be one of: ${TYPES.join(', ')}` });
    let sessionId = null;
    if (req.query.sessionId !== undefined) {
      sessionId = parseId(req.query.sessionId);
      if (!sessionId) return res.status(400).json({ status: 'error', message: 'Invalid sessionId' });
    }
    if (from) {
      to = (await pool.query(`SELECT (($1::date + INTERVAL '1 month')::date - 1) AS d`, [from])).rows[0].d;
    } else {
      const def = await pool.query(`SELECT date_trunc('month', ${TODAY})::date AS first, (date_trunc('month', ${TODAY}) + INTERVAL '1 month' - INTERVAL '1 day')::date AS last`);
      from = req.query.fromDate ?? def.rows[0].first;
      to = req.query.toDate ?? def.rows[0].last;
    }
    if (to < from) return res.status(400).json({ status: 'error', message: 'toDate cannot be before fromDate' });
    const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 + 1;
    if (days > 366) return res.status(400).json({ status: 'error', message: 'The period can be at most 366 days' });
    const { rows } = await pool.query(
      `${SELECT_E}
        WHERE e.start_date <= $2 AND COALESCE(e.end_date, e.start_date) >= $1
          AND ($3::text IS NULL OR e.event_type = $3) AND ($4::int IS NULL OR e.session_id = $4)
        ORDER BY e.start_date, e.event_id`,
      [from, to, type, sessionId]
    );
    res.json({ status: 'success', fromDate: from, toDate: to, data: rows.map(formatEvent) });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/calendar/:id ----------
export async function getEvent(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid event id' });
    const { rows } = await pool.query(`${SELECT_E} WHERE e.event_id = $1`, [id]);
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Event not found' });
    res.json({ status: 'success', data: formatEvent(rows[0]) });
  } catch (err) {
    next(err);
  }
}

// ---------- PUT /api/calendar/:id  (send only what changes) ----------
export async function updateEvent(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid event id' });
    const { errors, v } = readFields(req.body || {}, { required: false });
    if (!errors.length && !Object.keys(v).length) errors.push('Send at least one field to change');
    if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    const old = await pool.query('SELECT * FROM academic_calendar_event WHERE event_id = $1', [id]);
    if (!old.rows[0]) return res.status(404).json({ status: 'error', message: 'Event not found' });
    const start = v.start_date ?? old.rows[0].start_date;
    const end = v.end_date !== undefined ? v.end_date : old.rows[0].end_date;
    if (end && end < start) return res.status(400).json({ status: 'error', message: 'endDate cannot be before startDate' });
    if (await sessionMissing(v)) return res.status(404).json({ status: 'error', message: 'Session not found' });
    const cols = Object.keys(v);
    await pool.query(`UPDATE academic_calendar_event SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE event_id = $1`, [id, ...cols.map((c) => v[c])]);
    const out = await pool.query(`${SELECT_E} WHERE e.event_id = $1`, [id]);
    await writeAudit({
      action: 'UPDATE_CALENDAR_EVENT', entityType: 'academic_calendar_event', entityId: id, performedBy: req.user.id,
      oldValue: Object.fromEntries(cols.map((c) => [c, old.rows[0][c]])), newValue: v, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Event updated', data: formatEvent(out.rows[0]) });
  } catch (err) {
    next(err);
  }
}

// ---------- DELETE /api/calendar/:id ----------
// A calendar event holds no money or marks, so it can be removed. The audit log keeps what it was.
export async function deleteEvent(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid event id' });
    const del = await pool.query('DELETE FROM academic_calendar_event WHERE event_id = $1 RETURNING title, start_date, end_date, event_type', [id]);
    if (!del.rows[0]) return res.status(404).json({ status: 'error', message: 'Event not found' });
    await writeAudit({ action: 'DELETE_CALENDAR_EVENT', entityType: 'academic_calendar_event', entityId: id, performedBy: req.user.id, oldValue: del.rows[0], ip: req.ip });
    res.json({ status: 'success', message: 'Event removed' });
  } catch (err) {
    next(err);
  }
}