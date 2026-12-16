import pool from '../config/db.js';
import { parseId, isValidDate } from './helper.js';
import { TODAY_PK_SQL } from './sqlConstants.js';

export const bad = (res, message) => {
  res.status(400).json({ status: 'error', message });
  return null;
};

// ?format=csv gives a file for Excel. Default is json for the print page.
export function getFormat(req, res) {
  const f = req.query.format ?? 'json';
  if (f !== 'json' && f !== 'csv') return bad(res, 'format must be json or csv');
  return f;
}

// A text cell that starts with = + - @ could run as a formula in Excel, so we put a quote in front of it.
export function csvCell(v) {
  if (v === null || v === undefined) return '';
  let s = String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// columns = [{ key, label }]
export function sendReport(res, format, { title, filename, header, columns, rows, summary }) {
  if (format === 'csv') {
    const lines = [columns.map((c) => csvCell(c.label)).join(',')];
    for (const r of rows) lines.push(columns.map((c) => csvCell(r[c.key])).join(','));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}.csv"`);
    return res.send('\uFEFF' + lines.join('\r\n') + '\r\n');
  }
  return res.json({
    status: 'success',
    report: {
      title,
      ...header,
      generatedAt: new Date().toISOString(),
      generatedBy: res.req.user.username,
    },
    summary,
    data: rows,
  });
}

// from/to default to: first day of this month .. today. Longest range 366 days.
export async function getRange(req, res) {
  for (const k of ['fromDate', 'toDate']) {
    if (req.query[k] !== undefined && !isValidDate(req.query[k])) {
      return bad(res, `${k} must be a real date like 2026-12-01`);
    }
  }
  const { rows } = await pool.query(
    `SELECT COALESCE($1::date, date_trunc('month', ${TODAY_PK_SQL})::date) AS f, COALESCE($2::date, ${TODAY_PK_SQL}) AS t`,
    [req.query.fromDate ?? null, req.query.toDate ?? null]
  );
  const { f, t } = rows[0];
  if (f > t) return bad(res, 'fromDate cannot be after toDate');
  const days = (await pool.query('SELECT ($2::date - $1::date) AS d', [f, t])).rows[0].d;
  if (days > 365) return bad(res, 'The date range cannot be longer than 366 days');
  return { from: f, to: t };
}

export function optId(req, res, key) {
  if (req.query[key] === undefined) return { value: null };
  const id = parseId(req.query[key]);
  if (!id) {
    bad(res, `Invalid ${key}`);
    return { fail: true };
  }
  return { value: id };
}
