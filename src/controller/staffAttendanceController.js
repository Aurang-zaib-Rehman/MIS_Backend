import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate, getPagination } from '../utils/helper.js';

const STATUSES = ['Present', 'Late', 'Absent', 'Leave'];
const TODAY = "(now() AT TIME ZONE 'Asia/Karachi')::date";
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const hhmm = (t) => (t ? String(t).slice(0, 5) : null);

export function normalizeMonth(v) {
  if (typeof v !== 'string') return null;
  const m = /^(\d{4})-(\d{2})(?:-01)?$/.exec(v);
  if (!m) return null;
  const s = `${m[1]}-${m[2]}-01`;
  return isValidDate(s) ? s : null;
}

export const formatRecord = (r) => ({
  staffId: r.staff_id,
  date: r.attendance_date,
  status: r.status,
  checkIn: hhmm(r.check_in),
  checkOut: hhmm(r.check_out),
});

// ---------- PUT /api/staff-attendance/day ----------
// body: { date, records: [ { staffId, status, checkIn (optional "HH:MM"), checkOut (optional) } ] }
// Saves the whole day in one go (all or nothing). Marking again the same day changes the old record.
export async function markDay(req, res, next) {
  const b = req.body || {};
  const errors = [];
  if (!isValidDate(b.date)) errors.push('date must be a real date like 2026-12-08');
  if (!Array.isArray(b.records) || b.records.length < 1 || b.records.length > 500) {
    errors.push('records must be a list of 1 to 500 items');
  }
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });

  const seen = new Set();
  const rows = [];
  b.records.forEach((r, i) => {
    const at = `records[${i}]`;
    if (!r || typeof r !== 'object') return errors.push(`${at} must be an object`);
    const staffId = Number.isInteger(r.staffId) && r.staffId > 0 && r.staffId <= 2147483647 ? r.staffId : null;
    if (!staffId) return errors.push(`${at}.staffId must be a whole number`);
    if (seen.has(staffId)) return errors.push(`${at}: staffId ${staffId} is listed twice`);
    seen.add(staffId);
    if (!STATUSES.includes(r.status)) return errors.push(`${at}.status must be one of: ${STATUSES.join(', ')}`);
    const hasIn = r.checkIn !== undefined && r.checkIn !== null && r.checkIn !== '';
    const hasOut = r.checkOut !== undefined && r.checkOut !== null && r.checkOut !== '';
    if (hasIn && (typeof r.checkIn !== 'string' || !TIME_RE.test(r.checkIn))) return errors.push(`${at}.checkIn must look like 08:30`);
    if (hasOut && (typeof r.checkOut !== 'string' || !TIME_RE.test(r.checkOut))) return errors.push(`${at}.checkOut must look like 14:00`);
    if ((r.status === 'Absent' || r.status === 'Leave') && (hasIn || hasOut)) {
      return errors.push(`${at}: an ${r.status} record cannot have check-in or check-out time`);
    }
    if (hasIn && hasOut && r.checkOut <= r.checkIn) return errors.push(`${at}: checkOut must be after checkIn`);
    rows.push({ staffId, status: r.status, checkIn: hasIn ? r.checkIn : null, checkOut: hasOut ? r.checkOut : null });
  });
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const t = await client.query(`SELECT ${TODAY} AS today`);
    if (b.date > t.rows[0].today) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `Attendance cannot be marked for a future date (today is ${t.rows[0].today})` });
    }

    const ids = rows.map((r) => r.staffId);
    const st = await client.query('SELECT staff_id, status, hire_date FROM staff WHERE staff_id = ANY($1::int[]) FOR SHARE', [ids]);
    const map = new Map(st.rows.map((s) => [s.staff_id, s]));
    const problems = [];
    for (const id of ids) {
      const s = map.get(id);
      if (!s) problems.push(`Staff ${id} not found`);
      else if (s.status !== 'Active') problems.push(`Staff ${id} is ${s.status}. Only Active staff can be marked`);
      else if (s.hire_date > b.date) problems.push(`Staff ${id} was hired on ${s.hire_date}, after this date`);
    }
    if (problems.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'Some staff cannot be marked', errors: problems });
    }

    const old = await client.query(
      'SELECT staff_id, status FROM staff_attendance WHERE attendance_date = $1 AND staff_id = ANY($2::int[])',
      [b.date, ids]
    );
    const oldMap = Object.fromEntries(old.rows.map((r) => [r.staff_id, r.status]));

    for (const r of rows) {
      await client.query(
        `INSERT INTO staff_attendance (staff_id, attendance_date, status, check_in, check_out, marked_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (staff_id, attendance_date)
         DO UPDATE SET status = EXCLUDED.status, check_in = EXCLUDED.check_in, check_out = EXCLUDED.check_out, marked_by = EXCLUDED.marked_by`,
        [r.staffId, b.date, r.status, r.checkIn, r.checkOut, req.user.id]
      );
    }
    await client.query('COMMIT');

    const changed = rows.filter((r) => oldMap[r.staffId] !== undefined && oldMap[r.staffId] !== r.status);
    await writeAudit({
      action: 'MARK_STAFF_ATTENDANCE', entityType: 'staff_attendance', entityId: b.date, performedBy: req.user.id,
      oldValue: changed.length ? Object.fromEntries(changed.map((r) => [r.staffId, oldMap[r.staffId]])) : null,
      newValue: { date: b.date, saved: rows.length, newRecords: rows.length - old.rows.length, updatedRecords: old.rows.length }, ip: req.ip,
    });
    res.json({
      status: 'success',
      message: `Attendance saved for ${rows.length} staff`,
      data: { date: b.date, saved: rows.length, newRecords: rows.length - old.rows.length, updatedRecords: old.rows.length },
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    next(err);
  } finally {
    client.release();
  }
}

// ---------- GET /api/staff-attendance?date=2026-12-08 ----------
// Every Active staff member for that day (hired on or before it), with status or null when not marked yet.
export async function listDay(req, res, next) {
  try {
    if (req.query.date !== undefined && !isValidDate(req.query.date)) {
      return res.status(400).json({ status: 'error', message: 'date must be a real date like 2026-12-08' });
    }
    const { rows } = await pool.query(
      `SELECT s.staff_id, s.full_name, s.designation, a.status, a.check_in, a.check_out, u.username AS marked_by_name,
              COALESCE($1::date, ${TODAY}) AS the_date
         FROM staff s
         LEFT JOIN staff_attendance a ON a.staff_id = s.staff_id AND a.attendance_date = COALESCE($1::date, ${TODAY})
         LEFT JOIN user_account u ON u.user_id = a.marked_by
        WHERE s.status = 'Active' AND s.hire_date <= COALESCE($1::date, ${TODAY})
        ORDER BY s.full_name, s.staff_id`,
      [req.query.date ?? null]
    );
    const counts = { Present: 0, Late: 0, Absent: 0, Leave: 0, notMarked: 0 };
    for (const r of rows) counts[r.status ?? 'notMarked']++;
    const date = rows[0]?.the_date ?? req.query.date ?? (await pool.query(`SELECT ${TODAY} AS d`)).rows[0].d;
    res.json({
      status: 'success',
      date,
      counts,
      data: rows.map((r) => ({
        staffId: r.staff_id,
        fullName: r.full_name,
        designation: r.designation,
        status: r.status,
        checkIn: hhmm(r.check_in),
        checkOut: hhmm(r.check_out),
        markedBy: r.marked_by_name,
      })),
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/staff-attendance/summary?month=2026-12&staffId= ----------
// Per staff: how many Present / Late / Absent / Leave days in the month. Default month = this month.
export async function summary(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);
    let month = null;
    if (req.query.month !== undefined) {
      month = normalizeMonth(req.query.month);
      if (!month) return res.status(400).json({ status: 'error', message: 'month must look like 2026-12' });
    }
    let staffId = null;
    if (req.query.staffId !== undefined) {
      staffId = parseId(req.query.staffId);
      if (!staffId) return res.status(400).json({ status: 'error', message: 'Invalid staffId' });
    }
    const base = `
      FROM staff s
      LEFT JOIN staff_attendance a ON a.staff_id = s.staff_id
        AND a.attendance_date >= COALESCE($1::date, date_trunc('month', ${TODAY})::date)
        AND a.attendance_date < COALESCE($1::date, date_trunc('month', ${TODAY})::date) + INTERVAL '1 month'
      WHERE ($2::int IS NULL OR s.staff_id = $2)
        AND (s.status = 'Active' OR a.staff_id IS NOT NULL)
      GROUP BY s.staff_id, s.full_name, s.designation`;
    const total = await pool.query(`SELECT COUNT(*)::int AS n FROM (SELECT 1 ${base}) x`, [month, staffId]);
    const { rows } = await pool.query(
      `SELECT s.staff_id, s.full_name, s.designation,
              COUNT(*) FILTER (WHERE a.status = 'Present')::int AS present,
              COUNT(*) FILTER (WHERE a.status = 'Late')::int AS late,
              COUNT(*) FILTER (WHERE a.status = 'Absent')::int AS absent,
              COUNT(*) FILTER (WHERE a.status = 'Leave')::int AS leave,
              COUNT(a.staff_id)::int AS marked_days
         ${base}
        ORDER BY s.full_name, s.staff_id
        LIMIT $3 OFFSET $4`,
      [month, staffId, limit, offset]
    );
    const m = month ?? (await pool.query(`SELECT date_trunc('month', ${TODAY})::date AS d`)).rows[0].d;
    res.json({
      status: 'success',
      month: m,
      data: rows.map((r) => ({
        staffId: r.staff_id, fullName: r.full_name, designation: r.designation,
        present: r.present, late: r.late, absent: r.absent, leave: r.leave, markedDays: r.marked_days,
      })),
      pagination: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}