import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidPhone, getPagination } from '../utils/helper.js';

const TYPES = ['Individual', 'Organization', 'Anonymous'];

const SELECT_D = `
  SELECT d.donor_id, d.donor_name, d.contact, d.address, d.donor_type,
         COALESCE((SELECT SUM(x.amount) FROM donation x WHERE x.donor_id = d.donor_id), 0) AS total_donated,
         (SELECT COUNT(*)::int FROM donation x WHERE x.donor_id = d.donor_id) AS donations_count
    FROM donor d`;

export const formatDonor = (r) => ({
  id: r.donor_id,
  donorName: r.donor_name,
  donorType: r.donor_type,
  contact: r.contact,
  address: r.address,
  totalDonated: Number(r.total_donated),
  donationsCount: r.donations_count,
});

// Checks the fields that were sent. Returns { errors, values } (values use column names).
function readFields(b, { required }) {
  const errors = [];
  const v = {};
  if (b.donorName !== undefined || required) {
    if (typeof b.donorName !== 'string' || b.donorName.trim().length < 2 || b.donorName.trim().length > 150) {
      errors.push('donorName is required (2 to 150 characters)');
    } else v.donor_name = b.donorName.trim();
  }
  if (b.donorType !== undefined) {
    if (!TYPES.includes(b.donorType)) errors.push(`donorType must be one of: ${TYPES.join(', ')}`);
    else v.donor_type = b.donorType;
  }
  if (b.contact !== undefined) {
    if (b.contact === null || b.contact === '') v.contact = null;
    else if (!isValidPhone(b.contact) || b.contact.trim().length > 50) errors.push('contact must be a phone number like 0300-1234567');
    else v.contact = b.contact.trim();
  }
  if (b.address !== undefined) {
    if (b.address === null || b.address === '') v.address = null;
    else if (typeof b.address !== 'string' || b.address.trim().length > 300) errors.push('address must be text up to 300 characters');
    else v.address = b.address.trim();
  }
  return { errors, v };
}

// ---------- POST /api/donors ----------
// body: { donorName, donorType (default Individual), contact, address }
export async function createDonor(req, res, next) {
  try {
    const { errors, v } = readFields(req.body || {}, { required: true });
    if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    const ins = await pool.query(
      `INSERT INTO donor (donor_name, donor_type, contact, address) VALUES ($1, COALESCE($2, 'Individual'), $3, $4) RETURNING donor_id`,
      [v.donor_name, v.donor_type ?? null, v.contact ?? null, v.address ?? null]
    );
    const out = await pool.query(`${SELECT_D} WHERE d.donor_id = $1`, [ins.rows[0].donor_id]);
    await writeAudit({
      action: 'CREATE_DONOR', entityType: 'donor', entityId: ins.rows[0].donor_id, performedBy: req.user.id,
      newValue: { donorName: v.donor_name, donorType: v.donor_type ?? 'Individual' }, ip: req.ip,
    });
    res.status(201).json({ status: 'success', message: 'Donor created', data: formatDonor(out.rows[0]) });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/donors?q=&type=&page=&limit= ----------
export async function listDonors(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const type = req.query.type ?? null;
    if (type !== null && !TYPES.includes(type)) return res.status(400).json({ status: 'error', message: `type must be one of: ${TYPES.join(', ')}` });
    const q = typeof req.query.q === 'string' && req.query.q.trim() ? `%${req.query.q.trim().replace(/[\\%_]/g, '\\$&')}%` : null;
    const where = `WHERE ($1::text IS NULL OR d.donor_type = $1) AND ($2::text IS NULL OR d.donor_name ILIKE $2 OR d.contact ILIKE $2)`;
    const total = await pool.query(`SELECT COUNT(*)::int AS n FROM donor d ${where}`, [type, q]);
    const { rows } = await pool.query(`${SELECT_D} ${where} ORDER BY d.donor_name, d.donor_id LIMIT $3 OFFSET $4`, [type, q, limit, offset]);
    res.json({
      status: 'success',
      data: rows.map(formatDonor),
      pagination: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/donors/:id  (with the last 20 donations) ----------
export async function getDonor(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid donor id' });
    const { rows } = await pool.query(`${SELECT_D} WHERE d.donor_id = $1`, [id]);
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Donor not found' });
    const don = await pool.query(
      `SELECT x.donation_id, x.receipt_no, x.amount, x.donation_date, x.payment_method, x.purpose, f.campaign_title
         FROM donation x LEFT JOIN fundraising f ON f.fundraising_id = x.fundraising_id
        WHERE x.donor_id = $1 ORDER BY x.donation_date DESC, x.donation_id DESC LIMIT 20`,
      [id]
    );
    res.json({
      status: 'success',
      data: {
        ...formatDonor(rows[0]),
        recentDonations: don.rows.map((x) => ({
          id: x.donation_id, receiptNo: x.receipt_no, amount: Number(x.amount), date: x.donation_date,
          method: x.payment_method, purpose: x.purpose, campaign: x.campaign_title,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- PUT /api/donors/:id  (send only what changes) ----------
export async function updateDonor(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid donor id' });
    const { errors, v } = readFields(req.body || {}, { required: false });
    if (!errors.length && !Object.keys(v).length) errors.push('Send at least one field to change');
    if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    const old = await pool.query(`${SELECT_D} WHERE d.donor_id = $1`, [id]);
    if (!old.rows[0]) return res.status(404).json({ status: 'error', message: 'Donor not found' });
    const cols = Object.keys(v);
    await pool.query(`UPDATE donor SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE donor_id = $1`, [id, ...cols.map((c) => v[c])]);
    const out = await pool.query(`${SELECT_D} WHERE d.donor_id = $1`, [id]);
    await writeAudit({
      action: 'UPDATE_DONOR', entityType: 'donor', entityId: id, performedBy: req.user.id,
      oldValue: Object.fromEntries(cols.map((c) => [c, old.rows[0][c]])), newValue: v, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Donor updated', data: formatDonor(out.rows[0]) });
  } catch (err) {
    next(err);
  }
}