import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate, getPagination } from '../utils/helper.js';

const STATUSES = ['Planned', 'Active', 'Completed', 'Cancelled'];
// Planned -> Active -> Completed. Planned or Active can be Cancelled. Completed and Cancelled are final.
const NEXT = { Planned: ['Active', 'Cancelled'], Active: ['Completed', 'Cancelled'], Completed: [], Cancelled: [] };
const money = (n) => Math.round(Number(n) * 100) / 100;
const isAmount = (a) => typeof a === 'number' && Number.isFinite(a) && a > 0 && a <= 99999999.99 && Math.abs(Math.round(a * 100) - a * 100) < 1e-6;

const SELECT_F = `
  SELECT f.fundraising_id, f.campaign_title, f.target_amount, f.start_date, f.end_date, f.status, f.description,
         p.collected_amount, p.percent_collected,
         (SELECT COUNT(*)::int FROM donation d WHERE d.fundraising_id = f.fundraising_id) AS donations_count,
         COALESCE((SELECT SUM(e.amount) FROM expense e WHERE e.fundraising_id = f.fundraising_id), 0) AS spent
    FROM fundraising f
    JOIN v_fundraising_progress p ON p.fundraising_id = f.fundraising_id`;

export const formatCampaign = (r) => ({
  id: r.fundraising_id,
  campaignTitle: r.campaign_title,
  description: r.description,
  targetAmount: Number(r.target_amount),
  startDate: r.start_date,
  endDate: r.end_date,
  status: r.status,
  collected: Number(r.collected_amount),
  percentCollected: Number(r.percent_collected),
  donationsCount: r.donations_count,
  spent: Number(r.spent),
  balance: money(Number(r.collected_amount) - Number(r.spent)),
});

function readFields(b, { required }) {
  const errors = [];
  const v = {};
  if (b.campaignTitle !== undefined || required) {
    if (typeof b.campaignTitle !== 'string' || b.campaignTitle.trim().length < 3 || b.campaignTitle.trim().length > 200) {
      errors.push('campaignTitle is required (3 to 200 characters)');
    } else v.campaign_title = b.campaignTitle.trim();
  }
  if (b.targetAmount !== undefined || required) {
    if (!isAmount(b.targetAmount)) errors.push('targetAmount must be a number above 0 (up to 2 decimals)');
    else v.target_amount = b.targetAmount;
  }
  if (b.startDate !== undefined || required) {
    if (!isValidDate(b.startDate)) errors.push('startDate must be a real date like 2026-12-01');
    else v.start_date = b.startDate;
  }
  if (b.endDate !== undefined) {
    if (b.endDate === null) v.end_date = null;
    else if (!isValidDate(b.endDate)) errors.push('endDate must be a real date like 2027-01-31 (or null)');
    else v.end_date = b.endDate;
  }
  if (b.description !== undefined) {
    if (b.description === null || b.description === '') v.description = null;
    else if (typeof b.description !== 'string' || b.description.trim().length > 500) errors.push('description must be text up to 500 characters');
    else v.description = b.description.trim();
  }
  return { errors, v };
}

// ---------- POST /api/fundraising ----------
// body: { campaignTitle, targetAmount, startDate, endDate (optional), description (optional) }  -> starts as Planned
export async function createCampaign(req, res, next) {
  try {
    const { errors, v } = readFields(req.body || {}, { required: true });
    if (!errors.length && v.end_date && v.end_date < v.start_date) errors.push('endDate cannot be before startDate');
    if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    const ins = await pool.query(
      `INSERT INTO fundraising (campaign_title, target_amount, start_date, end_date, description) VALUES ($1, $2, $3, $4, $5) RETURNING fundraising_id`,
      [v.campaign_title, v.target_amount, v.start_date, v.end_date ?? null, v.description ?? null]
    );
    const out = await pool.query(`${SELECT_F} WHERE f.fundraising_id = $1`, [ins.rows[0].fundraising_id]);
    await writeAudit({
      action: 'CREATE_CAMPAIGN', entityType: 'fundraising', entityId: ins.rows[0].fundraising_id, performedBy: req.user.id,
      newValue: { campaignTitle: v.campaign_title, targetAmount: v.target_amount }, ip: req.ip,
    });
    res.status(201).json({ status: 'success', message: 'Campaign created (status Planned)', data: formatCampaign(out.rows[0]) });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/fundraising?status=&page=&limit= ----------
export async function listCampaigns(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const status = req.query.status ?? null;
    if (status !== null && !STATUSES.includes(status)) return res.status(400).json({ status: 'error', message: `status must be one of: ${STATUSES.join(', ')}` });
    const total = await pool.query('SELECT COUNT(*)::int AS n FROM fundraising WHERE ($1::text IS NULL OR status = $1)', [status]);
    const { rows } = await pool.query(
      `${SELECT_F} WHERE ($1::text IS NULL OR f.status = $1) ORDER BY f.start_date DESC, f.fundraising_id DESC LIMIT $2 OFFSET $3`,
      [status, limit, offset]
    );
    res.json({
      status: 'success',
      data: rows.map(formatCampaign),
      pagination: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/fundraising/:id  (with the last 20 donations) ----------
export async function getCampaign(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid campaign id' });
    const { rows } = await pool.query(`${SELECT_F} WHERE f.fundraising_id = $1`, [id]);
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Campaign not found' });
    const don = await pool.query(
      `SELECT d.donation_id, d.receipt_no, d.amount, d.donation_date, d.payment_method, o.donor_name
         FROM donation d JOIN donor o ON o.donor_id = d.donor_id
        WHERE d.fundraising_id = $1 ORDER BY d.donation_date DESC, d.donation_id DESC LIMIT 20`,
      [id]
    );
    res.json({
      status: 'success',
      data: {
        ...formatCampaign(rows[0]),
        recentDonations: don.rows.map((d) => ({
          id: d.donation_id, receiptNo: d.receipt_no, donor: d.donor_name, amount: Number(d.amount), date: d.donation_date, method: d.payment_method,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- PUT /api/fundraising/:id  (send only what changes; only Planned or Active campaigns) ----------
export async function updateCampaign(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid campaign id' });
  const { errors, v } = readFields(req.body || {}, { required: false });
  if (!errors.length && !Object.keys(v).length) errors.push('Send at least one field to change');
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query('SELECT * FROM fundraising WHERE fundraising_id = $1 FOR UPDATE', [id]);
    const c = cur.rows[0];
    if (!c) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Campaign not found' });
    }
    if (c.status === 'Completed' || c.status === 'Cancelled') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `A ${c.status} campaign cannot be changed` });
    }
    const start = v.start_date ?? c.start_date;
    const end = v.end_date !== undefined ? v.end_date : c.end_date;
    if (end && end < start) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'endDate cannot be before startDate' });
    }
    const cols = Object.keys(v);
    await client.query(`UPDATE fundraising SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE fundraising_id = $1`, [id, ...cols.map((k) => v[k])]);
    const out = await client.query(`${SELECT_F} WHERE f.fundraising_id = $1`, [id]);
    await client.query('COMMIT');
    await writeAudit({
      action: 'UPDATE_CAMPAIGN', entityType: 'fundraising', entityId: id, performedBy: req.user.id,
      oldValue: Object.fromEntries(cols.map((k) => [k, c[k]])), newValue: v, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Campaign updated', data: formatCampaign(out.rows[0]) });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    next(err);
  } finally {
    client.release();
  }
}

// ---------- PATCH /api/fundraising/:id/status ----------
// body: { status, reason (needed for Cancelled) }
export async function changeCampaignStatus(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid campaign id' });
  const b = req.body || {};
  const errors = [];
  if (!STATUSES.includes(b.status)) errors.push(`status must be one of: ${STATUSES.join(', ')}`);
  const reason = typeof b.reason === 'string' ? b.reason.trim() : '';
  if (b.status === 'Cancelled' && (reason.length < 5 || reason.length > 300)) errors.push('reason is required to cancel a campaign (5 to 300 characters)');
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query('SELECT status FROM fundraising WHERE fundraising_id = $1 FOR UPDATE', [id]);
    if (!cur.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Campaign not found' });
    }
    const from = cur.rows[0].status;
    if (!NEXT[from].includes(b.status)) {
      await client.query('ROLLBACK');
      const allowed = NEXT[from].length ? `It can only go to: ${NEXT[from].join(', ')}` : 'It is final and cannot change';
      return res.status(409).json({ status: 'error', message: `A ${from} campaign cannot become ${b.status}. ${allowed}` });
    }
    await client.query('UPDATE fundraising SET status = $2 WHERE fundraising_id = $1', [id, b.status]);
    const out = await client.query(`${SELECT_F} WHERE f.fundraising_id = $1`, [id]);
    await client.query('COMMIT');
    await writeAudit({
      action: 'CHANGE_CAMPAIGN_STATUS', entityType: 'fundraising', entityId: id, performedBy: req.user.id,
      oldValue: { status: from }, newValue: { status: b.status, ...(reason ? { reason } : {}) }, ip: req.ip,
    });
    res.json({ status: 'success', message: `Campaign is now ${b.status}`, data: formatCampaign(out.rows[0]) });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    next(err);
  } finally {
    client.release();
  }
}