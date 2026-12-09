import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate, getPagination } from '../utils/helper.js';

const METHODS = ['Cash', 'Bank Transfer', 'Cheque', 'Online', 'Mobile Wallet'];
const TODAY = "(now() AT TIME ZONE 'Asia/Karachi')::date";

const SELECT_DN = `
  SELECT d.donation_id, d.receipt_no, d.amount, d.donation_date, d.payment_method, d.purpose, d.created_at,
         o.donor_id, o.donor_name, o.donor_type, f.fundraising_id, f.campaign_title, u.username AS received_by_name
    FROM donation d
    JOIN donor o ON o.donor_id = d.donor_id
    LEFT JOIN fundraising f ON f.fundraising_id = d.fundraising_id
    LEFT JOIN user_account u ON u.user_id = d.received_by`;

export const formatDonation = (r) => ({
  id: r.donation_id,
  receiptNo: r.receipt_no,
  amount: Number(r.amount),
  date: r.donation_date,
  method: r.payment_method,
  purpose: r.purpose,
  donor: { id: r.donor_id, name: r.donor_name, type: r.donor_type },
  campaign: r.fundraising_id ? { id: r.fundraising_id, title: r.campaign_title } : null,
  receivedBy: r.received_by_name,
});

// ---------- POST /api/donations ----------
// body: { donorId, amount, paymentMethod, donationDate (optional, default today), fundraisingId (optional), purpose (optional) }
// A campaign must be Active, and the date cannot be before its start date. A receipt number (DN-...) is made automatically.
export async function receiveDonation(req, res, next) {
  const b = req.body || {};
  const errors = [];
  const donorId = Number.isInteger(b.donorId) && b.donorId > 0 && b.donorId <= 2147483647 ? b.donorId : null;
  if (!donorId) errors.push('donorId is required (whole number)');
  const a = b.amount;
  if (typeof a !== 'number' || !Number.isFinite(a) || a <= 0 || a > 99999999.99 || Math.abs(Math.round(a * 100) - a * 100) > 1e-6) {
    errors.push('amount must be a number above 0 (up to 2 decimals)');
  }
  if (!METHODS.includes(b.paymentMethod)) errors.push(`paymentMethod must be one of: ${METHODS.join(', ')}`);
  if (b.donationDate !== undefined && !isValidDate(b.donationDate)) errors.push('donationDate must be a real date like 2026-12-08');
  let fundraisingId = null;
  if (b.fundraisingId !== undefined && b.fundraisingId !== null) {
    fundraisingId = Number.isInteger(b.fundraisingId) && b.fundraisingId > 0 && b.fundraisingId <= 2147483647 ? b.fundraisingId : null;
    if (!fundraisingId) errors.push('fundraisingId must be a whole number');
  }
  let purpose = null;
  if (b.purpose !== undefined && b.purpose !== null && b.purpose !== '') {
    if (typeof b.purpose !== 'string' || b.purpose.trim().length > 200) errors.push('purpose must be text up to 200 characters');
    else purpose = b.purpose.trim();
  }
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const t = await client.query(`SELECT ${TODAY} AS today`);
    const date = b.donationDate ?? t.rows[0].today;
    if (date > t.rows[0].today) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `donationDate cannot be in the future (today is ${t.rows[0].today})` });
    }
    const donor = await client.query('SELECT donor_id FROM donor WHERE donor_id = $1', [donorId]);
    if (!donor.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Donor not found' });
    }
    if (fundraisingId) {
      const f = await client.query('SELECT status, start_date FROM fundraising WHERE fundraising_id = $1 FOR SHARE', [fundraisingId]);
      if (!f.rows[0]) {
        await client.query('ROLLBACK');
        return res.status(404).json({ status: 'error', message: 'Campaign not found' });
      }
      if (f.rows[0].status !== 'Active') {
        await client.query('ROLLBACK');
        return res.status(409).json({ status: 'error', message: `Donations can only go to an Active campaign. This one is ${f.rows[0].status}` });
      }
      if (date < f.rows[0].start_date) {
        await client.query('ROLLBACK');
        return res.status(400).json({ status: 'error', message: `donationDate cannot be before the campaign start date (${f.rows[0].start_date})` });
      }
    }
    const ins = await client.query(
      `INSERT INTO donation (donor_id, fundraising_id, amount, donation_date, payment_method, purpose, received_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING donation_id`,
      [donorId, fundraisingId, a, date, b.paymentMethod, purpose, req.user.id]
    );
    const out = await client.query(`${SELECT_DN} WHERE d.donation_id = $1`, [ins.rows[0].donation_id]);
    await client.query('COMMIT');
    const data = formatDonation(out.rows[0]);
    await writeAudit({
      action: 'RECEIVE_DONATION', entityType: 'donation', entityId: data.id, performedBy: req.user.id,
      newValue: { receiptNo: data.receiptNo, donorId, amount: a, method: b.paymentMethod, fundraisingId }, ip: req.ip,
    });
    res.status(201).json({ status: 'success', message: `Donation received. Receipt ${data.receiptNo}`, data });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    next(err);
  } finally {
    client.release();
  }
}

// ---------- GET /api/donations?donorId=&fundraisingId=&method=&fromDate=&toDate=&page=&limit= ----------
export async function listDonations(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const ids = {};
    for (const key of ['donorId', 'fundraisingId']) {
      ids[key] = null;
      if (req.query[key] !== undefined) {
        ids[key] = parseId(req.query[key]);
        if (!ids[key]) return res.status(400).json({ status: 'error', message: `Invalid ${key}` });
      }
    }
    const method = req.query.method ?? null;
    if (method !== null && !METHODS.includes(method)) return res.status(400).json({ status: 'error', message: `method must be one of: ${METHODS.join(', ')}` });
    for (const key of ['fromDate', 'toDate']) {
      if (req.query[key] !== undefined && !isValidDate(req.query[key])) {
        return res.status(400).json({ status: 'error', message: `${key} must be a real date like 2026-12-01` });
      }
    }
    const where = `
      WHERE ($1::int IS NULL OR d.donor_id = $1) AND ($2::int IS NULL OR d.fundraising_id = $2)
        AND ($3::text IS NULL OR d.payment_method = $3) AND ($4::date IS NULL OR d.donation_date >= $4) AND ($5::date IS NULL OR d.donation_date <= $5)`;
    const params = [ids.donorId, ids.fundraisingId, method, req.query.fromDate ?? null, req.query.toDate ?? null];
    const total = await pool.query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(d.amount), 0) AS sum FROM donation d ${where}`, params);
    const { rows } = await pool.query(`${SELECT_DN} ${where} ORDER BY d.donation_date DESC, d.donation_id DESC LIMIT $6 OFFSET $7`, [...params, limit, offset]);
    res.json({
      status: 'success',
      data: rows.map(formatDonation),
      totalAmount: Number(total.rows[0].sum), // of everything that matches the filters, not only this page
      pagination: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/donations/:id  (the receipt) ----------
export async function getDonation(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid donation id' });
    const { rows } = await pool.query(`${SELECT_DN} WHERE d.donation_id = $1`, [id]);
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Donation not found' });
    res.json({ status: 'success', data: formatDonation(rows[0]) });
  } catch (err) {
    next(err);
  }
}