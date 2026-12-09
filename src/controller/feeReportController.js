import pool from '../config/db.js';
import { parseId, isValidDate, getPagination } from '../utils/helper.js';

const TODAY = "(now() AT TIME ZONE 'Asia/Karachi')::date";
const money = (n) => Math.round(Number(n) * 100) / 100;

function normalizeMonth(v) {
  if (typeof v !== 'string') return null;
  const m = /^(\d{4})-(\d{2})(?:-01)?$/.exec(v);
  if (!m) return null;
  const s = `${m[1]}-${m[2]}-01`;
  return isValidDate(s) ? s : null;
}

function optId(req, res, key) {
  if (req.query[key] === undefined) return { value: null };
  const id = parseId(req.query[key]);
  if (!id) {
    res.status(400).json({ status: 'error', message: `Invalid ${key}` });
    return { bad: true };
  }
  return { value: id };
}

// ---------- GET /api/fee-reports/dues?month=&darjaId=&page=&limit= ----------
// Every voucher that is not fully paid (Pending or Partial), with the total outstanding.
export async function dues(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const dj = optId(req, res, 'darjaId');
    if (dj.bad) return;
    let month = null;
    if (req.query.month !== undefined) {
      month = normalizeMonth(req.query.month);
      if (!month) return res.status(400).json({ status: 'error', message: 'month must look like 2026-12' });
    }
    const where = `
      WHERE b.status IN ('Pending','Partial')
        AND ($1::date IS NULL OR b.academic_month = $1)
        AND ($2::int IS NULL OR EXISTS (SELECT 1 FROM student_enrollment e WHERE e.student_id = b.student_id AND e.status = 'Current' AND e.darja_id = $2))`;
    const params = [month, dj.value];
    const tot = await pool.query(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(b.outstanding), 0) AS outstanding FROM v_fee_voucher_balance b ${where}`,
      params
    );
    const { rows } = await pool.query(
      `SELECT b.voucher_id, b.voucher_no, b.academic_month, b.due_date, b.net_payable, b.total_paid, b.outstanding, b.status,
              (b.due_date < ${TODAY}) AS overdue, s.student_id, s.admission_no, s.full_name
         FROM v_fee_voucher_balance b JOIN student s ON s.student_id = b.student_id
         ${where}
        ORDER BY b.academic_month, s.admission_no
        LIMIT $3 OFFSET $4`,
      [...params, limit, offset]
    );
    res.json({
      status: 'success',
      totals: { vouchers: tot.rows[0].n, outstanding: money(tot.rows[0].outstanding) },
      data: rows.map((r) => ({
        voucherId: r.voucher_id,
        voucherNo: r.voucher_no,
        student: { id: r.student_id, admissionNo: r.admission_no, fullName: r.full_name },
        month: r.academic_month,
        dueDate: r.due_date,
        netPayable: Number(r.net_payable),
        paid: Number(r.total_paid),
        outstanding: Number(r.outstanding),
        status: r.status,
        overdue: r.overdue,
      })),
      pagination: { page, limit, total: tot.rows[0].n, totalPages: Math.ceil(tot.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/fee-reports/defaulters?darjaId=&page=&limit= ----------
// Students who have at least one voucher past its due date and not fully paid. Biggest amount first.
export async function defaulters(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const dj = optId(req, res, 'darjaId');
    if (dj.bad) return;
    const base = `
      FROM v_fee_voucher_balance b
      JOIN student s ON s.student_id = b.student_id
      JOIN guardian g ON g.guardian_id = s.guardian_id
      LEFT JOIN student_enrollment e ON e.student_id = s.student_id AND e.status = 'Current'
      LEFT JOIN darja d ON d.darja_id = e.darja_id
     WHERE b.status IN ('Pending','Partial') AND b.due_date < ${TODAY}
       AND ($1::int IS NULL OR e.darja_id = $1)
     GROUP BY s.student_id, s.admission_no, s.full_name, s.status, s.contact_number, g.full_name, g.contact_number, d.darja_name`;
    const tot = await pool.query(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(amt), 0) AS amount
         FROM (SELECT SUM(b.outstanding) AS amt ${base}) x`,
      [dj.value]
    );
    const { rows } = await pool.query(
      `SELECT s.student_id, s.admission_no, s.full_name, s.status AS student_status, s.contact_number,
              g.full_name AS guardian_name, g.contact_number AS guardian_contact, d.darja_name,
              COUNT(*)::int AS overdue_vouchers, SUM(b.outstanding) AS overdue_amount, MIN(b.due_date) AS oldest_due_date
         ${base}
        ORDER BY overdue_amount DESC, s.admission_no
        LIMIT $2 OFFSET $3`,
      [dj.value, limit, offset]
    );
    res.json({
      status: 'success',
      totals: { students: tot.rows[0].n, overdueAmount: money(tot.rows[0].amount) },
      data: rows.map((r) => ({
        student: { id: r.student_id, admissionNo: r.admission_no, fullName: r.full_name, status: r.student_status, contactNumber: r.contact_number },
        darja: r.darja_name,
        guardian: { fullName: r.guardian_name, contactNumber: r.guardian_contact },
        overdueVouchers: r.overdue_vouchers,
        overdueAmount: money(r.overdue_amount),
        oldestDueDate: r.oldest_due_date,
      })),
      pagination: { page, limit, total: tot.rows[0].n, totalPages: Math.ceil(tot.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/fee-reports/collection?fromDate=&toDate= ----------
// Money received in a period: total, by method, and by day. Default is this month until today. Up to 366 days.
export async function collection(req, res, next) {
  try {
    for (const key of ['fromDate', 'toDate']) {
      if (req.query[key] !== undefined && !isValidDate(req.query[key])) {
        return res.status(400).json({ status: 'error', message: `${key} must be a real date like 2026-12-01` });
      }
    }
    const def = await pool.query(`SELECT date_trunc('month', ${TODAY})::date AS first, ${TODAY} AS today`);
    const from = req.query.fromDate ?? def.rows[0].first;
    const to = req.query.toDate ?? def.rows[0].today;
    if (to < from) return res.status(400).json({ status: 'error', message: 'toDate cannot be before fromDate' });
    const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 + 1;
    if (days > 366) return res.status(400).json({ status: 'error', message: 'The period can be at most 366 days' });

    const tot = await pool.query(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount_paid), 0) AS sum FROM fee_payment WHERE payment_date BETWEEN $1 AND $2`,
      [from, to]
    );
    const byMethod = await pool.query(
      `SELECT payment_method, COUNT(*)::int AS n, SUM(amount_paid) AS sum FROM fee_payment
        WHERE payment_date BETWEEN $1 AND $2 GROUP BY payment_method ORDER BY sum DESC`,
      [from, to]
    );
    const byDay = await pool.query(
      `SELECT payment_date, COUNT(*)::int AS n, SUM(amount_paid) AS sum FROM fee_payment
        WHERE payment_date BETWEEN $1 AND $2 GROUP BY payment_date ORDER BY payment_date`,
      [from, to]
    );
    res.json({
      status: 'success',
      data: {
        fromDate: from,
        toDate: to,
        totalCollected: money(tot.rows[0].sum),
        payments: tot.rows[0].n,
        byMethod: byMethod.rows.map((r) => ({ method: r.payment_method, payments: r.n, amount: money(r.sum) })),
        byDay: byDay.rows.map((r) => ({ date: r.payment_date, payments: r.n, amount: money(r.sum) })),
      },
    });
  } catch (err) {
    next(err);
  }
}