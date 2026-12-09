import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate, getPagination } from '../utils/helper.js';

const METHODS = ['Cash', 'Bank Transfer', 'Cheque', 'Online', 'Mobile Wallet'];
const STATUSES = ['Generated', 'Partially Paid', 'Paid', 'Cancelled'];
const TODAY = "(now() AT TIME ZONE 'Asia/Karachi')::date";
const money = (n) => Math.round(Number(n) * 100) / 100;

const isMoney = (a) =>
  typeof a === 'number' && Number.isFinite(a) && a >= 0 && a <= 99999999.99 && Math.abs(Math.round(a * 100) - a * 100) < 1e-6;

function normalizeMonth(v) {
  if (typeof v !== 'string') return null;
  const m = /^(\d{4})-(\d{2})(?:-01)?$/.exec(v);
  if (!m) return null;
  const s = `${m[1]}-${m[2]}-01`;
  return isValidDate(s) ? s : null;
}

async function rollback(client) {
  try {
    await client.query('ROLLBACK');
  } catch {
    /* ignore */
  }
}

const SELECT_PAY = `
  SELECT r.payroll_id, r.pay_month, r.basic_salary, r.bonus, r.deductions, r.advance_deduction, r.net_payable, r.status, r.generated_at,
         s.staff_id, s.full_name, s.designation, u.username AS generated_by_name,
         COALESCE((SELECT SUM(p.amount_paid) FROM salary_payment p WHERE p.payroll_id = r.payroll_id), 0) AS total_paid
    FROM payroll r
    JOIN staff s ON s.staff_id = r.staff_id
    LEFT JOIN user_account u ON u.user_id = r.generated_by`;

export const formatPayroll = (r) => ({
  id: r.payroll_id,
  month: r.pay_month,
  staff: { id: r.staff_id, fullName: r.full_name, designation: r.designation },
  basicSalary: Number(r.basic_salary),
  bonus: Number(r.bonus),
  deductions: Number(r.deductions),
  advanceDeduction: Number(r.advance_deduction),
  netPayable: Number(r.net_payable),
  paid: Number(r.total_paid),
  remaining: money(Number(r.net_payable) - Number(r.total_paid)),
  status: r.status,
  generatedBy: r.generated_by_name,
  generatedAt: r.generated_at,
});

export const formatSalaryPayment = (p) => ({
  id: p.payment_id,
  paymentRef: p.payment_ref,
  amount: Number(p.amount_paid),
  date: p.payment_date,
  method: p.method,
  remarks: p.remarks,
  paidBy: p.paid_by_name,
});

const PAYMENTS_SQL = `
  SELECT p.payment_id, p.payment_ref, p.amount_paid, p.payment_date, p.method, p.remarks, u.username AS paid_by_name
    FROM salary_payment p LEFT JOIN user_account u ON u.user_id = p.paid_by
   WHERE p.payroll_id = $1 ORDER BY p.payment_date, p.payment_id`;

// ---------- POST /api/payroll/generate ----------
// body: { month: "2026-12", staffId (optional), deductAbsences (optional true/false, default false) }
// Makes one payroll line for every Active staff member who has a salary and was hired by the end of that month.
// Basic salary is copied from the staff record. With deductAbsences = true, each Absent day costs basic salary / 30.
// Staff who already have a payroll for that month (even a cancelled one) are skipped.
export async function generatePayroll(req, res, next) {
  const b = req.body || {};
  const month = normalizeMonth(b.month);
  const errors = [];
  if (!month) errors.push('month is required and must look like 2026-12');
  let staffId = null;
  if (b.staffId !== undefined) {
    staffId = Number.isInteger(b.staffId) && b.staffId > 0 && b.staffId <= 2147483647 ? b.staffId : null;
    if (!staffId) errors.push('staffId must be a whole number');
  }
  if (b.deductAbsences !== undefined && typeof b.deductAbsences !== 'boolean') errors.push('deductAbsences must be true or false');
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
  const deductAbsences = b.deductAbsences === true;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const t = await client.query(`SELECT date_trunc('month', ${TODAY})::date AS this_month`);
    if (month > t.rows[0].this_month) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'Payroll cannot be made for a future month' });
    }

    const staff = await client.query(
      `SELECT staff_id, full_name, status, basic_salary, hire_date FROM staff
        WHERE ($1::int IS NULL OR staff_id = $1) AND ($1::int IS NOT NULL OR status = 'Active')
        ORDER BY staff_id`,
      [staffId]
    );
    if (staffId && !staff.rows[0]) {
      await client.query('ROLLBACK');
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
    await rollback(client);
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
      `${SELECT_PAY} ${where} ORDER BY r.pay_month DESC, s.full_name, r.payroll_id LIMIT $4 OFFSET $5`,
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
    const { rows } = await pool.query(`${SELECT_PAY} WHERE r.payroll_id = $1`, [id]);
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Payroll not found' });
    const pays = await pool.query(PAYMENTS_SQL, [id]);
    res.json({ status: 'success', data: { ...formatPayroll(rows[0]), payments: pays.rows.map(formatSalaryPayment) } });
  } catch (err) {
    next(err);
  }
}

// ---------- PATCH /api/payroll/:id/adjust ----------
// body: { bonus, deductions, advanceDeduction (send any of them), reason (required) }
// Only while nothing has been paid yet. Salary after the change cannot be below 0.
export async function adjustPayroll(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid payroll id' });
  const b = req.body || {};
  const errors = [];
  const fields = { bonus: 'bonus', deductions: 'deductions', advanceDeduction: 'advance_deduction' };
  const changes = {};
  for (const [key, col] of Object.entries(fields)) {
    if (b[key] === undefined) continue;
    if (!isMoney(b[key])) errors.push(`${key} must be a number from 0 (up to 2 decimals)`);
    else changes[col] = b[key];
  }
  if (!Object.keys(changes).length && !errors.length) errors.push('Send at least one of: bonus, deductions, advanceDeduction');
  const reason = typeof b.reason === 'string' ? b.reason.trim() : '';
  if (reason.length < 5 || reason.length > 300) errors.push('reason is required (5 to 300 characters)');
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query('SELECT basic_salary, bonus, deductions, advance_deduction, status FROM payroll WHERE payroll_id = $1 FOR UPDATE', [id]);
    const p = cur.rows[0];
    if (!p) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Payroll not found' });
    }
    if (p.status !== 'Generated') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Only a payroll with no payment can be changed. This one is ${p.status}` });
    }
    const next_ = { bonus: Number(p.bonus), deductions: Number(p.deductions), advance_deduction: Number(p.advance_deduction), ...changes };
    const net = money(Number(p.basic_salary) + next_.bonus - next_.deductions - next_.advance_deduction);
    if (net < 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `Deductions are too high. Net salary would be ${net}, it cannot be below 0` });
    }
    const cols = Object.keys(changes);
    await client.query(
      `UPDATE payroll SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE payroll_id = $1`,
      [id, ...cols.map((c) => changes[c])]
    );
    const out = await client.query(`${SELECT_PAY} WHERE r.payroll_id = $1`, [id]);
    await client.query('COMMIT');

    await writeAudit({
      action: 'ADJUST_PAYROLL', entityType: 'payroll', entityId: id, performedBy: req.user.id,
      oldValue: { bonus: Number(p.bonus), deductions: Number(p.deductions), advanceDeduction: Number(p.advance_deduction) },
      newValue: { ...changes, reason }, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Payroll updated', data: formatPayroll(out.rows[0]) });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- PATCH /api/payroll/:id/cancel ----------
// body: { reason }. Only when nothing has been paid. The line stays in the history as Cancelled.
export async function cancelPayroll(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid payroll id' });
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (reason.length < 5 || reason.length > 300) {
    return res.status(400).json({ status: 'error', message: 'Validation failed', errors: ['reason is required (5 to 300 characters)'] });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query('SELECT status FROM payroll WHERE payroll_id = $1 FOR UPDATE', [id]);
    if (!cur.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Payroll not found' });
    }
    if (cur.rows[0].status !== 'Generated') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Only a payroll with no payment can be cancelled. This one is ${cur.rows[0].status}` });
    }
    await client.query("UPDATE payroll SET status = 'Cancelled' WHERE payroll_id = $1", [id]);
    const out = await client.query(`${SELECT_PAY} WHERE r.payroll_id = $1`, [id]);
    await client.query('COMMIT');
    await writeAudit({
      action: 'CANCEL_PAYROLL', entityType: 'payroll', entityId: id, performedBy: req.user.id,
      oldValue: { status: 'Generated' }, newValue: { status: 'Cancelled', reason }, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Payroll cancelled', data: formatPayroll(out.rows[0]) });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- POST /api/payroll/:id/pay ----------
// body: { amountPaid, method, paymentDate (optional, default today), remarks (optional) }
// Part payments are fine. More than the remaining salary is refused. A payment reference (SP-...) is made automatically.
export async function paySalary(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid payroll id' });
  const b = req.body || {};
  const errors = [];
  const a = b.amountPaid;
  if (!isMoney(a) || a <= 0) errors.push('amountPaid must be a number above 0 (up to 2 decimals)');
  if (!METHODS.includes(b.method)) errors.push(`method must be one of: ${METHODS.join(', ')}`);
  if (b.paymentDate !== undefined && !isValidDate(b.paymentDate)) errors.push('paymentDate must be a real date like 2026-12-08');
  let remarks = null;
  if (b.remarks !== undefined && b.remarks !== null && b.remarks !== '') {
    if (typeof b.remarks !== 'string' || b.remarks.trim().length > 300) errors.push('remarks must be text up to 300 characters');
    else remarks = b.remarks.trim();
  }
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (b.paymentDate) {
      const t = await client.query(`SELECT ${TODAY} AS today`);
      if (b.paymentDate > t.rows[0].today) {
        await client.query('ROLLBACK');
        return res.status(400).json({ status: 'error', message: `paymentDate cannot be in the future (today is ${t.rows[0].today})` });
      }
    }
    const cur = await client.query(
      `SELECT r.status, r.net_payable, COALESCE((SELECT SUM(amount_paid) FROM salary_payment WHERE payroll_id = r.payroll_id), 0) AS paid
         FROM payroll r WHERE r.payroll_id = $1 FOR UPDATE`,
      [id]
    );
    const p = cur.rows[0];
    if (!p) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Payroll not found' });
    }
    if (p.status === 'Cancelled') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'This payroll is cancelled. No payment can be made' });
    }
    const balance = money(Number(p.net_payable) - Number(p.paid));
    if (balance <= 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'This salary is already fully paid' });
    }
    if (a > balance) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Amount is more than the remaining salary. The remaining salary is ${balance}` });
    }
    const ins = await client.query(
      `INSERT INTO salary_payment (payroll_id, amount_paid, payment_date, method, paid_by, remarks)
       VALUES ($1, $2, COALESCE($3::date, ${TODAY}), $4, $5, $6) RETURNING payment_id`,
      [id, a, b.paymentDate ?? null, b.method, req.user.id, remarks]
    );
    const pay = await client.query(
      `SELECT p.payment_id, p.payment_ref, p.amount_paid, p.payment_date, p.method, p.remarks, u.username AS paid_by_name
         FROM salary_payment p LEFT JOIN user_account u ON u.user_id = p.paid_by WHERE p.payment_id = $1`,
      [ins.rows[0].payment_id]
    );
    const pr = await client.query(`${SELECT_PAY} WHERE r.payroll_id = $1`, [id]);
    await client.query('COMMIT');

    const payment = formatSalaryPayment(pay.rows[0]);
    await writeAudit({
      action: 'PAY_SALARY', entityType: 'salary_payment', entityId: payment.id, performedBy: req.user.id,
      newValue: { paymentRef: payment.paymentRef, payrollId: id, amount: a, method: b.method }, ip: req.ip,
    });
    res.status(201).json({
      status: 'success',
      message: `Salary payment saved. Reference ${payment.paymentRef}`,
      data: { payment, payroll: formatPayroll(pr.rows[0]) },
    });
  } catch (err) {
    await rollback(client);
    next(err); // the database also refuses an overpayment, in case two people pay at the same moment
  } finally {
    client.release();
  }
}