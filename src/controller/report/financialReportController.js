import pool from '../../config/db.js';
import { normalizeMonth } from '../../utils/helper.js';
import { TODAY_PK_SQL as TODAY } from '../../utils/sqlConstants.js';
import { roundMoney as money } from '../../utils/formatters.js';
import { bad, getFormat, sendReport, getRange, optId } from '../../utils/reportExport.js';

// ---------- GET /api/reports/payroll?month=2026-12&format= ----------
// Every salary of one month (default this month). Cancelled salaries are listed but not counted in the totals.
export async function payrollReport(req, res, next) {
  try {
    const format = getFormat(req, res);
    if (!format) return;
    let month = null;
    if (req.query.month !== undefined) {
      month = normalizeMonth(req.query.month);
      if (!month) return bad(res, 'month must look like 2026-12');
    }
    const { rows } = await pool.query(
      `WITH m AS (SELECT COALESCE($1::date, date_trunc('month', ${TODAY})::date) AS d)
       SELECT to_char(m.d, 'YYYY-MM') AS month, p.payroll_id, st.staff_id, st.full_name, st.designation,
              p.basic_salary, p.bonus, p.deductions, p.advance_deduction, b.net_payable, b.total_paid, b.remaining_balance, b.status
         FROM m
         JOIN payroll p ON p.pay_month = m.d
         JOIN v_payroll_balance b ON b.payroll_id = p.payroll_id
         JOIN staff st ON st.staff_id = p.staff_id
        ORDER BY st.full_name, p.payroll_id`,
      [month]
    );
    const label = rows[0]?.month ?? (await pool.query(`SELECT to_char(COALESCE($1::date, date_trunc('month', ${TODAY})::date), 'YYYY-MM') AS m`, [month])).rows[0].m;
    const data = rows.map((r) => ({
      payrollId: r.payroll_id, staffId: r.staff_id, fullName: r.full_name, designation: r.designation,
      basicSalary: money(r.basic_salary), bonus: money(r.bonus), deductions: money(r.deductions), advanceDeduction: money(r.advance_deduction),
      netPayable: money(r.net_payable), paid: money(r.total_paid),
      remaining: r.status === 'Cancelled' ? 0 : money(r.remaining_balance), status: r.status,
    }));
    const live = data.filter((r) => r.status !== 'Cancelled');
    const sum = (k) => money(live.reduce((s, r) => s + r[k], 0));
    sendReport(res, format, {
      title: 'Payroll Report',
      filename: `payroll-${label}`,
      header: { month: label },
      columns: [
        { key: 'fullName', label: 'Name' }, { key: 'designation', label: 'Designation' }, { key: 'basicSalary', label: 'Basic' },
        { key: 'bonus', label: 'Bonus' }, { key: 'deductions', label: 'Deductions' }, { key: 'advanceDeduction', label: 'Advance' },
        { key: 'netPayable', label: 'Net Payable' }, { key: 'paid', label: 'Paid' }, { key: 'remaining', label: 'Remaining' }, { key: 'status', label: 'Status' },
      ],
      rows: data,
      summary: { salaries: live.length, cancelled: data.length - live.length, netPayable: sum('netPayable'), paid: sum('paid'), remaining: sum('remaining') },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/reports/donations?fromDate=&toDate=&donorId=&fundraisingId=&format= ----------
export async function donationsReport(req, res, next) {
  try {
    const format = getFormat(req, res);
    if (!format) return;
    const dn = optId(req, res, 'donorId');
    if (dn.fail) return;
    const fr = optId(req, res, 'fundraisingId');
    if (fr.fail) return;
    const range = await getRange(req, res);
    if (!range) return;
    const { rows } = await pool.query(
      `SELECT d.donation_id, d.receipt_no, d.donation_date, d.amount, d.payment_method, d.purpose,
              dr.donor_name, f.campaign_title
         FROM donation d
         JOIN donor dr ON dr.donor_id = d.donor_id
         LEFT JOIN fundraising f ON f.fundraising_id = d.fundraising_id
        WHERE d.donation_date BETWEEN $1 AND $2
          AND ($3::int IS NULL OR d.donor_id = $3)
          AND ($4::int IS NULL OR d.fundraising_id = $4)
        ORDER BY d.donation_date, d.donation_id`,
      [range.from, range.to, dn.value, fr.value]
    );
    const data = rows.map((r) => ({
      id: r.donation_id, receiptNo: r.receipt_no, date: r.donation_date, donor: r.donor_name,
      campaign: r.campaign_title ?? 'General (no campaign)', amount: money(r.amount), method: r.payment_method, purpose: r.purpose,
    }));
    const byCampaign = {};
    for (const r of data) byCampaign[r.campaign] = money((byCampaign[r.campaign] ?? 0) + r.amount);
    sendReport(res, format, {
      title: 'Donations Report',
      filename: `donations-${range.from}-to-${range.to}`,
      header: { fromDate: range.from, toDate: range.to },
      columns: [
        { key: 'date', label: 'Date' }, { key: 'receiptNo', label: 'Receipt No' }, { key: 'donor', label: 'Donor' },
        { key: 'campaign', label: 'Campaign' }, { key: 'amount', label: 'Amount' }, { key: 'method', label: 'Method' }, { key: 'purpose', label: 'Purpose' },
      ],
      rows: data,
      summary: { donations: data.length, totalAmount: money(data.reduce((s, r) => s + r.amount, 0)), byCampaign },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/reports/expenses?fromDate=&toDate=&categoryId=&fundedBy=&format= ----------
export async function expensesReport(req, res, next) {
  try {
    const format = getFormat(req, res);
    if (!format) return;
    const ca = optId(req, res, 'categoryId');
    if (ca.fail) return;
    const funds = ['Donation', 'Fundraising', 'Fee Collection', 'Other'];
    const fundedBy = req.query.fundedBy ?? null;
    if (fundedBy !== null && !funds.includes(fundedBy)) return bad(res, `fundedBy must be one of: ${funds.join(', ')}`);
    const range = await getRange(req, res);
    if (!range) return;
    const { rows } = await pool.query(
      `SELECT e.exp_id, e.expense_date, e.amount, e.details, e.funded_by, c.category_name
         FROM expense e JOIN expense_category c ON c.category_id = e.category_id
        WHERE e.expense_date BETWEEN $1 AND $2
          AND ($3::int IS NULL OR e.category_id = $3)
          AND ($4::text IS NULL OR e.funded_by = $4)
        ORDER BY e.expense_date, e.exp_id`,
      [range.from, range.to, ca.value, fundedBy]
    );
    const data = rows.map((r) => ({ id: r.exp_id, date: r.expense_date, category: r.category_name, details: r.details, amount: money(r.amount), fundedBy: r.funded_by }));
    const byCategory = {};
    for (const r of data) byCategory[r.category] = money((byCategory[r.category] ?? 0) + r.amount);
    sendReport(res, format, {
      title: 'Expenses Report',
      filename: `expenses-${range.from}-to-${range.to}`,
      header: { fromDate: range.from, toDate: range.to },
      columns: [
        { key: 'date', label: 'Date' }, { key: 'category', label: 'Category' }, { key: 'details', label: 'Details' },
        { key: 'amount', label: 'Amount' }, { key: 'fundedBy', label: 'Funded By' },
      ],
      rows: data,
      summary: { expenses: data.length, totalAmount: money(data.reduce((s, r) => s + r.amount, 0)), byCategory },
    });
  } catch (err) {
    next(err);
  }
}
