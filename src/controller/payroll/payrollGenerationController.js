import pool from '../../config/db.js';
import { writeAudit } from '../../audit/audit.js';
import { safeRollback } from '../../utils/dbTransaction.js';
import { TODAY_PK_SQL as TODAY } from '../../utils/sqlConstants.js';
import { roundMoney as money } from '../../utils/formatters.js';
import { parseId, isPositiveIntId, normalizeMonth, getPagination } from '../../utils/helper.js';
import {
  STATUSES,
  SELECT_PAYROLL,
  PAYMENTS_SQL,
  formatPayroll,
  formatSalaryPayment,
} from './payrollHelpers.js';

// ---------- POST /api/payroll/generate ----------
export async function generatePayroll(req, res, next) {
  const b = req.body || {};
  const month = normalizeMonth(b.month);
  const errors = [];
  if (!month) errors.push('month is required and must look like 2026-12');
  let staffId = null;
  if (b.staffId !== undefined) {
    staffId = isPositiveIntId(b.staffId) ? b.staffId : null;
    if (!staffId) errors.push('staffId must be a whole number');
  }
  if (b.deductAbsences !== undefined && typeof b.deductAbsences !== 'boolean') {
    errors.push('deductAbsences must be true or false');
  }
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
  const deductAbsences = b.deductAbsences === true;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const t = await client.query(`SELECT date_trunc('month', ${TODAY})::date AS this_month`);
    if (month > t.rows[0].this_month) {
      await safeRollback(client);
      return res.status(400).json({ status: 'error', message: 'Payroll cannot be made for a future month' });
    }

    const staff = await client.query(
      `SELECT staff_id, full_name, status, basic_salary, hire_date FROM staff
        WHERE ($1::int IS NULL OR staff_id = $1) AND ($1::int IS NOT NULL OR status = 'Active')
        ORDER BY staff_id`,
      [staffId]
    );
    if (staffId && !staff.rows[0]) {
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Staff not found' });
    }

    const created = [];
    const skipped = [];
    for (const s of staff.rows) {
      const who = { staffId: s.staff_id, fullName: s.full_name };
      if (s.status !== 'Active') { skipped.push({ ...who, reason: `Staff is ${s.status}` }); continue; }
      const hired = await client.query(`SELECT ($1::date + INTERVAL '1 month')::date > $2::date AS ok`, [month, s.hire_date]);
      if (!hired.rows[0].ok) { skipped.push({ ...who, reason: 'Hired after this month' }); continue; }
      const basic = Number(s.basic_salary);
      if (basic <= 0) { skipped.push({ ...who, reason: 'No basic salary set' }); continue; }
      const dup = await client.query('SELECT status FROM payroll WHERE staff_id = $1 AND pay_month = $2', [s.staff_id, month]);
      if (dup.rows[0]) { skipped.push({ ...who, reason: `Payroll already exists (${dup.rows[0].status})` }); continue; }

      let deductions = 0;
      if (deductAbsences) {
        const ab = await client.query(
          `SELECT COUNT(*)::int AS n FROM staff_attendance
            WHERE staff_id = $1 AND status = 'Absent' AND attendance_date >= $2::date AND attendance_date < ($2::date + INTERVAL '1 month')`,
          [s.staff_id, month]
        );
        deductions = Math.min(basic, money((basic / 30) * ab.rows[0].n));
      }
      const ins = await client.query(
        `INSERT INTO payroll (staff_id, pay_month, basic_salary, deductions, generated_by) VALUES ($1, $2, $3, $4, $5) RETURNING payroll_id`,
        [s.staff_id, month, basic, deductions, req.user.id]
      );
      created.push({ payrollId: ins.rows[0].payroll_id, ...who, basicSalary: basic, deductions });
    }
    await client.query('COMMIT');

    await writeAudit({
      action: 'GENERATE_PAYROLL', entityType: 'payroll', entityId: month, performedBy: req.user.id,
      newValue: { month, deductAbsences, created: created.length, skipped: skipped.length }, ip: req.ip,
    });
    res.status(created.length ? 201 : 200).json({
      status: 'success',
      message: `${created.length} payroll lines created, ${skipped.length} skipped`,
      data: { month, created, skipped },
    });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- GET /api/payroll?month=&staffId=&status=&page=&limit= ----------
export async function listPayroll(req, res, next) {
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
    const status = req.query.status ?? null;
    if (status !== null && !STATUSES.includes(status)) {
      return res.status(400).json({ status: 'error', message: `status must be one of: ${STATUSES.join(', ')}` });
    }
    const where = `WHERE ($1::date IS NULL OR r.pay_month = $1) AND ($2::int IS NULL OR r.staff_id = $2) AND ($3::text IS NULL OR r.status = $3)`;
    const params = [month, staffId, status];
    const tot = await pool.query(
      `SELECT COUNT(*)::int AS n,
              COALESCE(SUM(r.net_payable) FILTER (WHERE r.status <> 'Cancelled'), 0) AS net,
              COALESCE(SUM((SELECT SUM(p.amount_paid) FROM salary_payment p WHERE p.payroll_id = r.payroll_id)) FILTER (WHERE r.status <> 'Cancelled'), 0) AS paid
         FROM payroll r ${where}`,
      params
    );
    const { rows } = await pool.query(
      `${SELECT_PAYROLL} ${where} ORDER BY r.pay_month DESC, s.full_name, r.payroll_id LIMIT $4 OFFSET $5`,
      [...params, limit, offset]
    );
    res.json({
      status: 'success',
      totals: {
        netPayable: money(tot.rows[0].net),
        paid: money(tot.rows[0].paid),
        remaining: money(Number(tot.rows[0].net) - Number(tot.rows[0].paid)),
      },
      data: rows.map(formatPayroll),
      pagination: { page, limit, total: tot.rows[0].n, totalPages: Math.ceil(tot.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/payroll/:id ----------
export async function getPayroll(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid payroll id' });
    const { rows } = await pool.query(`${SELECT_PAYROLL} WHERE r.payroll_id = $1`, [id]);
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Payroll not found' });
    const pays = await pool.query(PAYMENTS_SQL, [id]);
    res.json({ status: 'success', data: { ...formatPayroll(rows[0]), payments: pays.rows.map(formatSalaryPayment) } });
  } catch (err) {
    next(err);
  }
}
