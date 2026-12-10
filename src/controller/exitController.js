import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate, getPagination } from '../utils/helper.js';

// What the student's own status becomes for each kind of exit
const EXIT_TYPES = { Withdrawn: 'Withdrawn', Discontinued: 'Discontinued', 'Transferred Out': 'Withdrawn', Expelled: 'Discontinued' };
const TODAY = "(now() AT TIME ZONE 'Asia/Karachi')::date";

const SELECT_X = `
  SELECT x.exit_id, x.exit_date, x.reason_for_leaving, x.exit_type, u.username AS approved_by_name,
         s.student_id, s.admission_no, s.full_name, s.status AS student_status, s.contact_number,
         g.full_name AS guardian_name, g.contact_number AS guardian_contact,
         COALESCE((SELECT SUM(b.outstanding) FROM v_fee_voucher_balance b WHERE b.student_id = s.student_id AND b.status IN ('Pending','Partial')), 0) AS outstanding_fees
    FROM exit_record x
    JOIN student s ON s.student_id = x.student_id
    JOIN guardian g ON g.guardian_id = s.guardian_id
    LEFT JOIN user_account u ON u.user_id = x.approved_by`;

export const formatExit = (r) => ({
  id: r.exit_id,
  exitType: r.exit_type,
  exitDate: r.exit_date,
  reason: r.reason_for_leaving,
  approvedBy: r.approved_by_name,
  student: { id: r.student_id, admissionNo: r.admission_no, fullName: r.full_name, status: r.student_status, contactNumber: r.contact_number },
  guardian: { fullName: r.guardian_name, contactNumber: r.guardian_contact },
  outstandingFees: Math.round(Number(r.outstanding_fees) * 100) / 100,
});

// ---------- POST /api/exit-records ----------
// body: { studentId, exitType (Withdrawn / Discontinued / Transferred Out / Expelled), reason, exitDate (optional, default today) }
// What happens: the student becomes Withdrawn (for Withdrawn and Transferred Out) or Discontinued (for Discontinued and Expelled),
// the login is switched off, and the Current enrollment is closed (status Completed). Nothing is deleted.
// Graduation is not done here. It happens in the promotion step.
// Unpaid fee vouchers stay as they are, so the dues are still visible. The answer shows the outstanding amount.
export async function createExit(req, res, next) {
  const b = req.body || {};
  const errors = [];
  const studentId = Number.isInteger(b.studentId) && b.studentId > 0 && b.studentId <= 2147483647 ? b.studentId : null;
  if (!studentId) errors.push('studentId is required (whole number)');
  if (!Object.keys(EXIT_TYPES).includes(b.exitType)) errors.push(`exitType must be one of: ${Object.keys(EXIT_TYPES).join(', ')}`);
  const reason = typeof b.reason === 'string' ? b.reason.trim() : '';
  if (reason.length < 5 || reason.length > 500) errors.push('reason is required (5 to 500 characters)');
  if (b.exitDate !== undefined && !isValidDate(b.exitDate)) errors.push('exitDate must be a real date like 2026-12-09');
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const s = await client.query('SELECT student_id, status, admission_date FROM student WHERE student_id = $1 FOR UPDATE', [studentId]);
    if (!s.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Student not found' });
    }
    if (!['Active', 'Suspended'].includes(s.rows[0].status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `This student is already ${s.rows[0].status}. Only an Active or Suspended student can leave` });
    }
    const t = await client.query(`SELECT ${TODAY} AS today`);
    const date = b.exitDate ?? t.rows[0].today;
    if (date > t.rows[0].today) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `exitDate cannot be in the future (today is ${t.rows[0].today})` });
    }
    if (date < s.rows[0].admission_date) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `exitDate cannot be before the admission date (${s.rows[0].admission_date})` });
    }

    const ins = await client.query(
      `INSERT INTO exit_record (student_id, exit_date, reason_for_leaving, exit_type, approved_by) VALUES ($1, $2, $3, $4, $5) RETURNING exit_id`,
      [studentId, date, reason, b.exitType, req.user.id]
    );
    const newStatus = EXIT_TYPES[b.exitType];
    await client.query('UPDATE student SET status = $2 WHERE student_id = $1', [studentId, newStatus]);
    const acc = await client.query('UPDATE user_account SET is_active = false WHERE student_id = $1 RETURNING user_id', [studentId]);
    const enr = await client.query(
      `UPDATE student_enrollment SET status = 'Completed', remarks = COALESCE(remarks || ' | ', '') || $2
        WHERE student_id = $1 AND status = 'Current' RETURNING enrollment_id`,
      [studentId, `Left: ${b.exitType}`]
    );
    const out = await client.query(`${SELECT_X} WHERE x.exit_id = $1`, [ins.rows[0].exit_id]);
    await client.query('COMMIT');

    const data = formatExit(out.rows[0]);
    await writeAudit({
      action: 'CREATE_EXIT_RECORD', entityType: 'exit_record', entityId: data.id, performedBy: req.user.id,
      oldValue: { studentStatus: s.rows[0].status },
      newValue: { studentId, exitType: b.exitType, exitDate: date, reason, studentStatus: newStatus, accountsDisabled: acc.rowCount, enrollmentsClosed: enr.rowCount }, ip: req.ip,
    });
    res.status(201).json({
      status: 'success',
      message: data.outstandingFees > 0
        ? `Exit saved. The student has unpaid fees of ${data.outstandingFees}`
        : 'Exit saved',
      data,
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    next(err);
  } finally {
    client.release();
  }
}

// ---------- GET /api/exit-records?q=&exitType=&fromDate=&toDate=&page=&limit= ----------
export async function listExits(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const types = ['Graduated', ...Object.keys(EXIT_TYPES)];
    const exitType = req.query.exitType ?? null;
    if (exitType !== null && !types.includes(exitType)) return res.status(400).json({ status: 'error', message: `exitType must be one of: ${types.join(', ')}` });
    for (const key of ['fromDate', 'toDate']) {
      if (req.query[key] !== undefined && !isValidDate(req.query[key])) {
        return res.status(400).json({ status: 'error', message: `${key} must be a real date like 2026-12-01` });
      }
    }
    const q = typeof req.query.q === 'string' && req.query.q.trim() ? `%${req.query.q.trim().replace(/[\\%_]/g, '\\$&')}%` : null;
    const where = `WHERE ($1::text IS NULL OR x.exit_type = $1) AND ($2::date IS NULL OR x.exit_date >= $2) AND ($3::date IS NULL OR x.exit_date <= $3)
                     AND ($4::text IS NULL OR s.full_name ILIKE $4 OR s.admission_no ILIKE $4)`;
    const params = [exitType, req.query.fromDate ?? null, req.query.toDate ?? null, q];
    const total = await pool.query(`SELECT COUNT(*)::int AS n FROM exit_record x JOIN student s ON s.student_id = x.student_id ${where}`, params);
    const { rows } = await pool.query(`${SELECT_X} ${where} ORDER BY x.exit_date DESC, x.exit_id DESC LIMIT $5 OFFSET $6`, [...params, limit, offset]);
    res.json({
      status: 'success',
      data: rows.map(formatExit),
      pagination: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/exit-records/:id ----------
export async function getExit(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid exit record id' });
    const { rows } = await pool.query(`${SELECT_X} WHERE x.exit_id = $1`, [id]);
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Exit record not found' });
    res.json({ status: 'success', data: formatExit(rows[0]) });
  } catch (err) {
    next(err);
  }
}