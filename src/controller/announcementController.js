import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate, getPagination } from '../utils/helper.js';

const AUDIENCES = ['All', 'Students', 'Teachers'];
const TODAY = "(now() AT TIME ZONE 'Asia/Karachi')::date";

// An announcement is "active" until its expiry date (that day included). No expiry date = never expires.
const SELECT_A = `
  SELECT a.announcement_id, a.title, a.content, a.published_at, a.target_audience, a.expiry_date,
         (a.expiry_date IS NOT NULL AND a.expiry_date < ${TODAY}) AS expired,
         u.username AS created_by_name
    FROM announcement a LEFT JOIN user_account u ON u.user_id = a.created_by`;

export const formatAnnouncement = (r) => ({
  id: r.announcement_id,
  title: r.title,
  content: r.content,
  targetAudience: r.target_audience,
  publishedAt: r.published_at,
  expiryDate: r.expiry_date,
  expired: r.expired,
  createdBy: r.created_by_name,
});

function readFields(b, { required }) {
  const errors = [];
  const v = {};
  if (b.title !== undefined || required) {
    if (typeof b.title !== 'string' || b.title.trim().length < 3 || b.title.trim().length > 200) errors.push('title is required (3 to 200 characters)');
    else v.title = b.title.trim();
  }
  if (b.content !== undefined || required) {
    if (typeof b.content !== 'string' || b.content.trim().length < 3 || b.content.trim().length > 5000) errors.push('content is required (3 to 5000 characters)');
    else v.content = b.content.trim();
  }
  if (b.targetAudience !== undefined) {
    if (!AUDIENCES.includes(b.targetAudience)) errors.push(`targetAudience must be one of: ${AUDIENCES.join(', ')}`);
    else v.target_audience = b.targetAudience;
  }
  if (b.expiryDate !== undefined) {
    if (b.expiryDate === null) v.expiry_date = null;
    else if (!isValidDate(b.expiryDate)) errors.push('expiryDate must be a real date like 2026-12-31 (or null for no expiry)');
    else v.expiry_date = b.expiryDate;
  }
  return { errors, v };
}

// A new expiry date cannot be in the past. Returns an error text or null.
async function pastExpiry(client, v) {
  if (v.expiry_date) {
    const t = await client.query(`SELECT ${TODAY} AS today`);
    if (v.expiry_date < t.rows[0].today) return `expiryDate cannot be in the past (today is ${t.rows[0].today})`;
  }
  return null;
}

// ---------- POST /api/announcements ----------
// body: { title, content, targetAudience (All / Students / Teachers, default All), expiryDate (optional) }
export async function createAnnouncement(req, res, next) {
  try {
    const { errors, v } = readFields(req.body || {}, { required: true });
    if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    const past = await pastExpiry(pool, v);
    if (past) return res.status(400).json({ status: 'error', message: past });
    const ins = await pool.query(
      `INSERT INTO announcement (title, content, target_audience, expiry_date, created_by)
       VALUES ($1, $2, COALESCE($3, 'All'), $4, $5) RETURNING announcement_id`,
      [v.title, v.content, v.target_audience ?? null, v.expiry_date ?? null, req.user.id]
    );
    const out = await pool.query(`${SELECT_A} WHERE a.announcement_id = $1`, [ins.rows[0].announcement_id]);
    await writeAudit({
      action: 'CREATE_ANNOUNCEMENT', entityType: 'announcement', entityId: ins.rows[0].announcement_id, performedBy: req.user.id,
      newValue: { title: v.title, targetAudience: v.target_audience ?? 'All', expiryDate: v.expiry_date ?? null }, ip: req.ip,
    });
    res.status(201).json({ status: 'success', message: 'Announcement published', data: formatAnnouncement(out.rows[0]) });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/announcements?audience=&active=true|false&page=&limit=   (admin: sees everything) ----------
export async function listAnnouncements(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const audience = req.query.audience ?? null;
    if (audience !== null && !AUDIENCES.includes(audience)) return res.status(400).json({ status: 'error', message: `audience must be one of: ${AUDIENCES.join(', ')}` });
    let active = null;
    if (req.query.active !== undefined) {
      if (req.query.active !== 'true' && req.query.active !== 'false') return res.status(400).json({ status: 'error', message: 'active must be true or false' });
      active = req.query.active === 'true';
    }
    const where = `WHERE ($1::text IS NULL OR a.target_audience = $1)
                     AND ($2::boolean IS NULL OR $2 = (a.expiry_date IS NULL OR a.expiry_date >= ${TODAY}))`;
    const total = await pool.query(`SELECT COUNT(*)::int AS n FROM announcement a ${where}`, [audience, active]);
    const { rows } = await pool.query(`${SELECT_A} ${where} ORDER BY a.published_at DESC, a.announcement_id DESC LIMIT $3 OFFSET $4`, [audience, active, limit, offset]);
    res.json({
      status: 'success',
      data: rows.map(formatAnnouncement),
      pagination: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/announcements/:id ----------
export async function getAnnouncement(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid announcement id' });
    const { rows } = await pool.query(`${SELECT_A} WHERE a.announcement_id = $1`, [id]);
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Announcement not found' });
    res.json({ status: 'success', data: formatAnnouncement(rows[0]) });
  } catch (err) {
    next(err);
  }
}

// ---------- PUT /api/announcements/:id  (send only what changes) ----------
export async function updateAnnouncement(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid announcement id' });
    const { errors, v } = readFields(req.body || {}, { required: false });
    if (!errors.length && !Object.keys(v).length) errors.push('Send at least one field to change');
    if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
    const past = await pastExpiry(pool, v);
    if (past) return res.status(400).json({ status: 'error', message: past });
    const old = await pool.query('SELECT title, content, target_audience, expiry_date FROM announcement WHERE announcement_id = $1', [id]);
    if (!old.rows[0]) return res.status(404).json({ status: 'error', message: 'Announcement not found' });
    const cols = Object.keys(v);
    await pool.query(`UPDATE announcement SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE announcement_id = $1`, [id, ...cols.map((c) => v[c])]);
    const out = await pool.query(`${SELECT_A} WHERE a.announcement_id = $1`, [id]);
    await writeAudit({
      action: 'UPDATE_ANNOUNCEMENT', entityType: 'announcement', entityId: id, performedBy: req.user.id,
      oldValue: Object.fromEntries(cols.map((c) => [c, old.rows[0][c]])), newValue: v, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Announcement updated', data: formatAnnouncement(out.rows[0]) });
  } catch (err) {
    next(err);
  }
}

// ---------- PATCH /api/announcements/:id/expire ----------
// Hides the announcement from students and teachers now. It stays in the admin list (history is never deleted).
export async function expireAnnouncement(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid announcement id' });
    const cur = await pool.query(`${SELECT_A} WHERE a.announcement_id = $1`, [id]);
    if (!cur.rows[0]) return res.status(404).json({ status: 'error', message: 'Announcement not found' });
    if (cur.rows[0].expired) return res.status(409).json({ status: 'error', message: 'This announcement is already expired' });
    await pool.query(`UPDATE announcement SET expiry_date = ${TODAY} - 1 WHERE announcement_id = $1`, [id]);
    const out = await pool.query(`${SELECT_A} WHERE a.announcement_id = $1`, [id]);
    await writeAudit({
      action: 'EXPIRE_ANNOUNCEMENT', entityType: 'announcement', entityId: id, performedBy: req.user.id,
      oldValue: { expiryDate: cur.rows[0].expiry_date }, newValue: { expiryDate: out.rows[0].expiry_date }, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Announcement expired', data: formatAnnouncement(out.rows[0]) });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/portal/student/announcements  and  GET /api/portal/teacher/announcements ----------
// Only active announcements for that person's group (All + Students, or All + Teachers). Newest first.
export async function myAnnouncements(req, res, next) {
  try {
    const group = req.user.role === 'teacher' ? 'Teachers' : 'Students';
    const { page, limit, offset } = getPagination(req.query);
    const where = `WHERE a.target_audience IN ('All', $1) AND (a.expiry_date IS NULL OR a.expiry_date >= ${TODAY})`;
    const total = await pool.query(`SELECT COUNT(*)::int AS n FROM announcement a ${where}`, [group]);
    const { rows } = await pool.query(`${SELECT_A} ${where} ORDER BY a.published_at DESC, a.announcement_id DESC LIMIT $2 OFFSET $3`, [group, limit, offset]);
    res.json({
      status: 'success',
      data: rows.map((r) => ({
        id: r.announcement_id,
        title: r.title,
        content: r.content,
        targetAudience: r.target_audience,
        publishedAt: r.published_at,
        expiryDate: r.expiry_date,
      })),
      pagination: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}