import { roundMoney as money } from '../../utils/formatters.js';

export const METHODS = ['Cash', 'Bank Transfer', 'Cheque', 'Online', 'Mobile Wallet'];
export const STATUSES = ['Generated', 'Partially Paid', 'Paid', 'Cancelled'];

export const isMoney = (a) =>
  typeof a === 'number' &&
  Number.isFinite(a) &&
  a >= 0 &&
  a <= 99999999.99 &&
  Math.abs(Math.round(a * 100) - a * 100) < 1e-6;

export const SELECT_PAYROLL = `
  SELECT r.payroll_id, r.pay_month, r.basic_salary, r.bonus, r.deductions, r.advance_deduction, r.net_payable, r.status, r.generated_at,
         s.staff_id, s.full_name, s.designation, u.username AS generated_by_name,
         COALESCE((SELECT SUM(p.amount_paid) FROM salary_payment p WHERE p.payroll_id = r.payroll_id), 0) AS total_paid
    FROM payroll r
    JOIN staff s ON s.staff_id = r.staff_id
    LEFT JOIN user_account u ON u.user_id = r.generated_by`;

export const PAYMENTS_SQL = `
  SELECT p.payment_id, p.payment_ref, p.amount_paid, p.payment_date, p.method, p.remarks, u.username AS paid_by_name
    FROM salary_payment p LEFT JOIN user_account u ON u.user_id = p.paid_by
   WHERE p.payroll_id = $1 ORDER BY p.payment_date, p.payment_id`;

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

export async function fetchPayroll(db, id) {
  const { rows } = await db.query(`${SELECT_PAYROLL} WHERE r.payroll_id = $1`, [id]);
  return rows[0] ? formatPayroll(rows[0]) : null;
}
