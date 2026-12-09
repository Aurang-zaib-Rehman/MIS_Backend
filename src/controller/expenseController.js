import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate, getPagination } from '../utils/helper.js';

const FUNDED_BY = ['Donation', 'Fundraising', 'Fee Collection', 'Other'];
const TODAY = "(now() AT TIME ZONE 'Asia/Karachi')::date";
const money = (n) => Math.round(Number(n) * 100) / 100;
const isAmount = (a) => typeof a === 'number' && Number.isFinite(a) && a > 0 && a <= 99999999.99 && Math.abs(Math.round(a * 100) - a * 100) < 1e-6;
const wholeId = (x) => (Number.isInteger(x) && x > 0 && x <= 2147483647 ? x : null);

// =============== Expense categories ===============

const formatCategory = (r) => ({
  id: r.category_id,
  categoryName: r.category_name,
  description: r.description,
  expensesCount: r.expenses_count,
  totalSpent: Number(r.total_spent),
});

const SELECT_C = `
  SELECT c.category_id, c.category_name, c.description,
         (SELECT COUNT(*)::int FROM expense e WHERE e.category_id = c.category_id) AS expenses_count,
         COALESCE((SELECT SUM(e.amount) FROM expense e WHERE e.category_id = c.category_id), 0) AS total_spent
    FROM expense_category c`;

function readCategory(b, { required }) {
  const errors = [];
  const v = {};
  if (b.categoryName !== undefined || required) {
    if (typeof b.categoryName !== 'string' || b.categoryName.trim().length < 2 || b.categoryName.trim().length > 100) {
      errors.push('categoryName is required (2 to 100 characters)');
    } else v.category_name = b.categoryName.trim();
  }
  if (b.description !== undefined) {
    if (b.description === null || b.description === '') v.description = null;
    else if (typeof b.description !== 'string' || b.description.trim().length > 300) errors.push('description must be text up to 300 characters');
    else v.description = b.description.trim();
  }
  return { errors, v };
}

// ---------- POST /api/expenses/categories ----------
export async function createCategory(req, res, next) {
  try {
    const { errors, v } = readCategory(req.body || {}, { required: true });
    if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    const ins = await pool.query('INSERT INTO expense_category (category_name, description) VALUES ($1, $2) RETURNING category_id', [v.category_name, v.description ?? null]);
    const out = await pool.query(`${SELECT_C} WHERE c.category_id = $1`, [ins.rows[0].category_id]);
    await writeAudit({ action: 'CREATE_EXPENSE_CATEGORY', entityType: 'expense_category', entityId: ins.rows[0].category_id, performedBy: req.user.id, newValue: { categoryName: v.category_name }, ip: req.ip });
    res.status(201).json({ status: 'success', message: 'Category created', data: formatCategory(out.rows[0]) });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/expenses/categories ----------
export async function listCategories(req, res, next) {
  try {
    const { rows } = await pool.query(`${SELECT_C} ORDER BY c.category_name`);
    res.json({ status: 'success', data: rows.map(formatCategory) });
  } catch (err) {
    next(err);
  }
}

// ---------- PUT /api/expenses/categories/:id ----------
export async function updateCategory(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid category id' });
    const { errors, v } = readCategory(req.body || {}, { required: false });
    if (!errors.length && !Object.keys(v).length) errors.push('Send at least one field to change');
    if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    const old = await pool.query('SELECT category_name, description FROM expense_category WHERE category_id = $1', [id]);
    if (!old.rows[0]) return res.status(404).json({ status: 'error', message: 'Category not found' });
    const cols = Object.keys(v);
    await pool.query(`UPDATE expense_category SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE category_id = $1`, [id, ...cols.map((c) => v[c])]);
    const out = await pool.query(`${SELECT_C} WHERE c.category_id = $1`, [id]);
    await writeAudit({
      action: 'UPDATE_EXPENSE_CATEGORY', entityType: 'expense_category', entityId: id, performedBy: req.user.id,
      oldValue: Object.fromEntries(cols.map((c) => [c, old.rows[0][c]])), newValue: v, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Category updated', data: formatCategory(out.rows[0]) });
  } catch (err) {
    next(err);
  }
}

// =============== Expenses ===============

const SELECT_E = `
  SELECT e.exp_id, e.expense_date, e.amount, e.details, e.funded_by, e.donation_id, e.fundraising_id, e.created_at,
         c.category_id, c.category_name, u.username AS recorded_by_name,
         d.receipt_no AS donation_receipt, f.campaign_title
    FROM expense e
    JOIN expense_category c ON c.category_id = e.category_id
    LEFT JOIN user_account u ON u.user_id = e.recorded_by
    LEFT JOIN donation d ON d.donation_id = e.donation_id
    LEFT JOIN fundraising f ON f.fundraising_id = e.fundraising_id`;

export const formatExpense = (r) => ({
  id: r.exp_id,
  date: r.expense_date,
  amount: Number(r.amount),
  details: r.details,
  category: { id: r.category_id, name: r.category_name },
  fundedBy: r.funded_by,
  donation: r.donation_id ? { id: r.donation_id, receiptNo: r.donation_receipt } : null,
  campaign: r.fundraising_id ? { id: r.fundraising_id, title: r.campaign_title } : null,
  recordedBy: r.recorded_by_name,
});

// ---------- POST /api/expenses ----------
// body: { categoryId, amount, fundedBy, details, expenseDate (optional, default today),
//         donationId (when fundedBy = Donation), fundraisingId (when fundedBy = Fundraising) }
// An expense paid from a donation cannot be more than what is left of that donation.
// An expense paid from a campaign cannot be more than what is left of the money that campaign collected.
export async function createExpense(req, res, next) {
  const b = req.body || {};
  const errors = [];
  const categoryId = wholeId(b.categoryId);
  if (!categoryId) errors.push('categoryId is required (whole number)');
  if (!isAmount(b.amount)) errors.push('amount must be a number above 0 (up to 2 decimals)');
  if (!FUNDED_BY.includes(b.fundedBy)) errors.push(`fundedBy must be one of: ${FUNDED_BY.join(', ')}`);
  if (typeof b.details !== 'string' || b.details.trim().length < 3 || b.details.trim().length > 500) errors.push('details is required (3 to 500 characters)');
  if (b.expenseDate !== undefined && !isValidDate(b.expenseDate)) errors.push('expenseDate must be a real date like 2026-12-08');
  const hasDon = b.donationId !== undefined && b.donationId !== null;
  const hasFund = b.fundraisingId !== undefined && b.fundraisingId !== null;
  const donationId = hasDon ? wholeId(b.donationId) : null;
  const fundraisingId = hasFund ? wholeId(b.fundraisingId) : null;
  if (hasDon && !donationId) errors.push('donationId must be a whole number');
  if (hasFund && !fundraisingId) errors.push('fundraisingId must be a whole number');
  if (FUNDED_BY.includes(b.fundedBy)) {
    if (b.fundedBy === 'Donation' && !hasDon) errors.push('donationId is required when fundedBy is Donation');
    if (b.fundedBy === 'Fundraising' && !hasFund) errors.push('fundraisingId is required when fundedBy is Fundraising');
    if (b.fundedBy !== 'Donation' && hasDon) errors.push('donationId can only be sent when fundedBy is Donation');
    if (b.fundedBy !== 'Fundraising' && hasFund) errors.push('fundraisingId can only be sent when fundedBy is Fundraising');
  }
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });

  const a = b.amount;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const t = await client.query(`SELECT ${TODAY} AS today`);
    const date = b.expenseDate ?? t.rows[0].today;
    if (date > t.rows[0].today) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `expenseDate cannot be in the future (today is ${t.rows[0].today})` });
    }
    const cat = await client.query('SELECT category_id FROM expense_category WHERE category_id = $1', [categoryId]);
    if (!cat.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Category not found' });
    }

    if (donationId) {
      const d = await client.query('SELECT amount FROM donation WHERE donation_id = $1 FOR UPDATE', [donationId]);
      if (!d.rows[0]) {
        await client.query('ROLLBACK');
        return res.status(404).json({ status: 'error', message: 'Donation not found' });
      }
      const used = await client.query('SELECT COALESCE(SUM(amount), 0) AS s FROM expense WHERE donation_id = $1', [donationId]);
      const left = money(Number(d.rows[0].amount) - Number(used.rows[0].s));
      if (a > left) {
        await client.query('ROLLBACK');
        return res.status(409).json({ status: 'error', message: `Amount is more than what is left of this donation. Left: ${left}` });
      }
    }
    if (fundraisingId) {
      const f = await client.query('SELECT fundraising_id FROM fundraising WHERE fundraising_id = $1 FOR UPDATE', [fundraisingId]);
      if (!f.rows[0]) {
        await client.query('ROLLBACK');
        return res.status(404).json({ status: 'error', message: 'Campaign not found' });
      }
      const got = await client.query('SELECT COALESCE(SUM(amount), 0) AS s FROM donation WHERE fundraising_id = $1', [fundraisingId]);
      const used = await client.query('SELECT COALESCE(SUM(amount), 0) AS s FROM expense WHERE fundraising_id = $1', [fundraisingId]);
      const left = money(Number(got.rows[0].s) - Number(used.rows[0].s));
      if (a > left) {
        await client.query('ROLLBACK');
        return res.status(409).json({ status: 'error', message: `Amount is more than what is left of this campaign money. Left: ${left}` });
      }
    }

    const ins = await client.query(
      `INSERT INTO expense (expense_date, amount, details, category_id, funded_by, donation_id, fundraising_id, recorded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING exp_id`,
      [date, a, b.details.trim(), categoryId, b.fundedBy, donationId, fundraisingId, req.user.id]
    );
    const out = await client.query(`${SELECT_E} WHERE e.exp_id = $1`, [ins.rows[0].exp_id]);
    await client.query('COMMIT');
    const data = formatExpense(out.rows[0]);
    await writeAudit({
      action: 'RECORD_EXPENSE', entityType: 'expense', entityId: data.id, performedBy: req.user.id,
      newValue: { amount: a, categoryId, fundedBy: b.fundedBy, donationId, fundraisingId, date }, ip: req.ip,
    });
    res.status(201).json({ status: 'success', message: 'Expense recorded', data });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    next(err);
  } finally {
    client.release();
  }
}

// ---------- GET /api/expenses?categoryId=&fundedBy=&fundraisingId=&fromDate=&toDate=&page=&limit= ----------
export async function listExpenses(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const ids = {};
    for (const key of ['categoryId', 'fundraisingId']) {
      ids[key] = null;
      if (req.query[key] !== undefined) {
        ids[key] = parseId(req.query[key]);
        if (!ids[key]) return res.status(400).json({ status: 'error', message: `Invalid ${key}` });
      }
    }
    const fundedBy = req.query.fundedBy ?? null;
    if (fundedBy !== null && !FUNDED_BY.includes(fundedBy)) return res.status(400).json({ status: 'error', message: `fundedBy must be one of: ${FUNDED_BY.join(', ')}` });
    for (const key of ['fromDate', 'toDate']) {
      if (req.query[key] !== undefined && !isValidDate(req.query[key])) {
        return res.status(400).json({ status: 'error', message: `${key} must be a real date like 2026-12-01` });
      }
    }
    const where = `
      WHERE ($1::int IS NULL OR e.category_id = $1) AND ($2::int IS NULL OR e.fundraising_id = $2) AND ($3::text IS NULL OR e.funded_by = $3)
        AND ($4::date IS NULL OR e.expense_date >= $4) AND ($5::date IS NULL OR e.expense_date <= $5)`;
    const params = [ids.categoryId, ids.fundraisingId, fundedBy, req.query.fromDate ?? null, req.query.toDate ?? null];
    const total = await pool.query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(e.amount), 0) AS sum FROM expense e ${where}`, params);
    const { rows } = await pool.query(`${SELECT_E} ${where} ORDER BY e.expense_date DESC, e.exp_id DESC LIMIT $6 OFFSET $7`, [...params, limit, offset]);
    res.json({
      status: 'success',
      data: rows.map(formatExpense),
      totalAmount: Number(total.rows[0].sum), // of everything that matches the filters, not only this page
      pagination: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/expenses/:id ----------
export async function getExpense(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid expense id' });
    const { rows } = await pool.query(`${SELECT_E} WHERE e.exp_id = $1`, [id]);
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Expense not found' });
    res.json({ status: 'success', data: formatExpense(rows[0]) });
  } catch (err) {
    next(err);
  }
}