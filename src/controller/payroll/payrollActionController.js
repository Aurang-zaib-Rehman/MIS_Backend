import pool from '../../config/db.js';
import { writeAudit } from '../../audit/audit.js';
import { safeRollback } from '../../utils/dbTransaction.js';
import { TODAY_PK_SQL as TODAY } from '../../utils/sqlConstants.js';
import { roundMoney as money } from '../../utils/formatters.js';
import { parseId, isValidDate } from '../../utils/helper.js';
import {
  METHODS,
  isMoney,
  fetchPayroll,
  formatSalaryPayment,
} from './payrollHelpers.js';

// ---------- PATCH /api/payroll/:id/adjust ----------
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
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Payroll not found' });
    }
    if (p.status !== 'Generated') {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: `Only a payroll with no payment can be changed. This one is ${p.status}` });
    }
    const next_ = { bonus: Number(p.bonus), deductions: Number(p.deductions), advance_deduction: Number(p.advance_deduction), ...changes };
    const net = money(Number(p.basic_salary) + next_.bonus - next_.deductions - next_.advance_deduction);
    if (net < 0) {
      await safeRollback(client);
      return res.status(400).json({ status: 'error', message: `Deductions are too high. Net salary would be ${net}, it cannot be below 0` });
    }
    const cols = Object.keys(changes);
    await client.query(
      `UPDATE payroll SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE payroll_id = $1`,
      [id, ...cols.map((c) => changes[c])]
    );
    const data = await fetchPayroll(client, id);
    await client.query('COMMIT');

    await writeAudit({
      action: 'ADJUST_PAYROLL', entityType: 'payroll', entityId: id, performedBy: req.user.id,
      oldValue: { bonus: Number(p.bonus), deductions: Number(p.deductions), advanceDeduction: Number(p.advance_deduction) },
      newValue: { ...changes, reason }, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Payroll updated', data });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- PATCH /api/payroll/:id/cancel ----------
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
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Payroll not found' });
    }
    if (cur.rows[0].status !== 'Generated') {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: `Only a payroll with no payment can be cancelled. This one is ${cur.rows[0].status}` });
    }
    await client.query("UPDATE payroll SET status = 'Cancelled' WHERE payroll_id = $1", [id]);
    const data = await fetchPayroll(client, id);
    await client.query('COMMIT');
    await writeAudit({
      action: 'CANCEL_PAYROLL', entityType: 'payroll', entityId: id, performedBy: req.user.id,
      oldValue: { status: 'Generated' }, newValue: { status: 'Cancelled', reason }, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Payroll cancelled', data });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- POST /api/payroll/:id/pay ----------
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
        await safeRollback(client);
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
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Payroll not found' });
    }
    if (p.status === 'Cancelled') {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: 'This payroll is cancelled. No payment can be made' });
    }
    const balance = money(Number(p.net_payable) - Number(p.paid));
    if (balance <= 0) {
      await safeRollback(client);
      return res.status(409).json({ status: 'error', message: 'This salary is already fully paid' });
    }
    if (a > balance) {
      await safeRollback(client);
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
    const payroll = await fetchPayroll(client, id);
    await client.query('COMMIT');

    const payment = formatSalaryPayment(pay.rows[0]);
    await writeAudit({
      action: 'PAY_SALARY', entityType: 'salary_payment', entityId: payment.id, performedBy: req.user.id,
      newValue: { paymentRef: payment.paymentRef, payrollId: id, amount: a, method: b.method }, ip: req.ip,
    });
    res.status(201).json({
      status: 'success',
      message: `Salary payment saved. Reference ${payment.paymentRef}`,
      data: { payment, payroll },
    });
  } catch (err) {
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}
