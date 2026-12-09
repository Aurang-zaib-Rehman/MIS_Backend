import pool from '../config/db.js';
import { isValidDate } from '../utils/helper.js';

const TODAY = "(now() AT TIME ZONE 'Asia/Karachi')::date";
const money = (n) => Math.round(Number(n) * 100) / 100;

// ---------- GET /api/finance-reports/summary?fromDate=&toDate= ----------
// Money in (fees, donations) and money out (salaries, expenses) for a period, plus expenses by category and by funding source.
// Default is this month until today. Up to 366 days.
export async function summary(req, res, next) {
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

    const led = await pool.query(
      `SELECT direction, txn_type, COALESCE(SUM(amount), 0) AS sum, COUNT(*)::int AS n
         FROM v_fund_ledger WHERE txn_date BETWEEN $1 AND $2 GROUP BY direction, txn_type`,
      [from, to]
    );
    const get = (type) => led.rows.find((r) => r.txn_type === type);
    const amt = (type) => money(get(type)?.sum ?? 0);
    const income = { feeCollection: amt('Fee payment'), donations: amt('Donation') };
    const outgoing = { salaries: amt('Salary payment'), expenses: amt('Expense') };
    const totalIncome = money(income.feeCollection + income.donations);
    const totalOutgoing = money(outgoing.salaries + outgoing.expenses);

    const byCat = await pool.query(
      `SELECT c.category_name, SUM(e.amount) AS sum, COUNT(*)::int AS n
         FROM expense e JOIN expense_category c ON c.category_id = e.category_id
        WHERE e.expense_date BETWEEN $1 AND $2 GROUP BY c.category_name ORDER BY sum DESC, c.category_name`,
      [from, to]
    );
    const byFund = await pool.query(
      `SELECT funded_by, SUM(amount) AS sum, COUNT(*)::int AS n FROM expense
        WHERE expense_date BETWEEN $1 AND $2 GROUP BY funded_by ORDER BY sum DESC, funded_by`,
      [from, to]
    );
    res.json({
      status: 'success',
      data: {
        fromDate: from,
        toDate: to,
        income: { ...income, total: totalIncome },
        outgoing: { ...outgoing, total: totalOutgoing },
        net: money(totalIncome - totalOutgoing),
        expensesByCategory: byCat.rows.map((r) => ({ category: r.category_name, expenses: r.n, amount: money(r.sum) })),
        expensesByFundingSource: byFund.rows.map((r) => ({ fundedBy: r.funded_by, expenses: r.n, amount: money(r.sum) })),
      },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/finance-reports/monthly?year=2026 ----------
// Twelve months: money in, money out and the difference. Default year = this year.
export async function monthly(req, res, next) {
  try {
    let year = null;
    if (req.query.year !== undefined) {
      if (!/^\d{4}$/.test(String(req.query.year)) || Number(req.query.year) < 2000 || Number(req.query.year) > 2100) {
        return res.status(400).json({ status: 'error', message: 'year must look like 2026' });
      }
      year = Number(req.query.year);
    }
    const y = year ?? (await pool.query(`SELECT EXTRACT(YEAR FROM ${TODAY})::int AS y`)).rows[0].y;
    const { rows } = await pool.query(
      `SELECT m.n AS month,
              COALESCE(SUM(l.amount) FILTER (WHERE l.direction = 'IN'), 0) AS money_in,
              COALESCE(SUM(l.amount) FILTER (WHERE l.direction = 'OUT'), 0) AS money_out
         FROM generate_series(1, 12) AS m(n)
         LEFT JOIN v_fund_ledger l
           ON l.txn_date >= make_date($1, m.n, 1) AND l.txn_date < (make_date($1, m.n, 1) + INTERVAL '1 month')
        GROUP BY m.n ORDER BY m.n`,
      [y]
    );
    const months = rows.map((r) => ({
      month: `${y}-${String(r.month).padStart(2, '0')}`,
      moneyIn: money(r.money_in),
      moneyOut: money(r.money_out),
      net: money(Number(r.money_in) - Number(r.money_out)),
    }));
    const totalIn = money(months.reduce((s, m) => s + m.moneyIn, 0));
    const totalOut = money(months.reduce((s, m) => s + m.moneyOut, 0));
    res.json({ status: 'success', year: y, totals: { moneyIn: totalIn, moneyOut: totalOut, net: money(totalIn - totalOut) }, data: months });
  } catch (err) {
    next(err);
  }
}