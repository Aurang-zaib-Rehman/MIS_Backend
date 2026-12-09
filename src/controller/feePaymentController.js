import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate, getPagination } from '../utils/helper.js';

const METHODS = ['Cash', 'Bank Transfer', 'Cheque', 'Online', 'Mobile Wallet'];
const TODAY = "(now() AT TIME ZONE 'Asia/Karachi')::date";

async function rollback(client) {
  try {
    await client.query('ROLLBACK');
  } catch {
    /* ignore */
  }
}

const SELECT_P = `
  SELECT p.payment_id, p.receipt_no, p.amount_paid, p.payment_date, p.payment_method, p.reference_no, p.remarks, p.created_at,
         u.username AS received_by_name,
         v.voucher_id, v.voucher_no, v.academic_month, v.net_payable, v.status AS voucher_status,
         s.student_id, s.admission_no, s.full_name,
         (SELECT COALESCE(SUM(x.amount_paid), 0) FROM fee_payment x WHERE x.voucher_id = v.voucher_id) AS voucher_paid
    FROM fee_payment p
    JOIN fee_voucher v ON v.voucher_id = p.voucher_id
    JOIN student s ON s.student_id = v.student_id
    LEFT JOIN user_account u ON u.user_id = p.received_by`;

export const formatPayment = (r) => ({
  id: r.payment_id,
  receiptNo: r.receipt_no,
  amount: Number(r.amount_paid),
  date: r.payment_date,
  method: r.payment_method,
  referenceNo: r.reference_no,
  remarks: r.remarks,
  receivedBy: r.received_by_name,
  student: { id: r.student_id, admissionNo: r.admission_no, fullName: r.full_name },
  voucher: {
    id: r.voucher_id,
    voucherNo: r.voucher_no,
    month: r.academic_month,
    netPayable: Number(r.net_payable),
    paid: Number(r.voucher_paid),
    outstanding: Math.round((Number(r.net_payable) - Number(r.voucher_paid)) * 100) / 100,
    status: r.voucher_status,
  },
});

// ---------- POST /api/fee-payments ----------
// body: { voucherId, amountPaid, paymentMethod, paymentDate (optional, default today), referenceNo (needed unless Cash), remarks (optional) }
// A part payment is fine. More than the balance is refused. A receipt number is made automatically.
export async function receivePayment(req, res, next) {
  const b = req.body || {};
  const errors = [];
  const voucherId = Number.isInteger(b.voucherId) && b.voucherId > 0 && b.voucherId <= 2147483647 ? b.voucherId : null;
  if (!voucherId) errors.push('voucherId is required (whole number)');
  const a = b.amountPaid;
  if (typeof a !== 'number' || !Number.isFinite(a) || a <= 0 || a > 99999999.99 || Math.abs(Math.round(a * 100) - a * 100) > 1e-6) {
    errors.push('amountPaid must be a number above 0 (up to 2 decimals)');
  }
  if (!METHODS.includes(b.paymentMethod)) errors.push(`paymentMethod must be one of: ${METHODS.join(', ')}`);
  if (b.paymentDate !== undefined && !isValidDate(b.paymentDate)) errors.push('paymentDate must be a real date like 2026-12-08');
  let ref = null;
  if (b.referenceNo !== undefined && b.referenceNo !== null && b.referenceNo !== '') {
    if (typeof b.referenceNo !== 'string' || b.referenceNo.trim().length > 50) errors.push('referenceNo must be text up to 50 characters');
    else ref = b.referenceNo.trim();
  }
  if (METHODS.includes(b.paymentMethod) && b.paymentMethod !== 'Cash' && !ref) {
    errors.push('referenceNo is required for Bank Transfer, Cheque, Online and Mobile Wallet');
  }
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
        await client.query('ROLLBACK');
        return res.status(400).json({ status: 'error', message: `paymentDate cannot be in the future (today is ${t.rows[0].today})` });
      }
    }

    const cur = await client.query(
      `SELECT v.status, v.net_payable,
              COALESCE((SELECT SUM(amount_paid) FROM fee_payment WHERE voucher_id = v.voucher_id), 0) AS paid
         FROM fee_voucher v WHERE v.voucher_id = $1 FOR UPDATE`,
      [voucherId]
    );
    const v = cur.rows[0];
    if (!v) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Voucher not found' });
    }
    if (v.status === 'Cancelled') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'This voucher is cancelled. No payment can be taken' });
    }
    const balance = Math.round((Number(v.net_payable) - Number(v.paid)) * 100) / 100;
    if (balance <= 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'This voucher is already fully paid' });
    }
    if (a > balance) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Amount is more than the balance. The balance of this voucher is ${balance}` });
    }

    const ins = await client.query(
      `INSERT INTO fee_payment (voucher_id, amount_paid, payment_date, payment_method, reference_no, received_by, remarks)
       VALUES ($1, $2, COALESCE($3::date, ${TODAY}), $4, $5, $6, $7) RETURNING payment_id`,
      [voucherId, a, b.paymentDate ?? null, b.paymentMethod, ref, req.user.id, remarks]
    );
    const pay = await client.query(`${SELECT_P} WHERE p.payment_id = $1`, [ins.rows[0].payment_id]);
    await client.query('COMMIT');

    const data = formatPayment(pay.rows[0]);
    await writeAudit({
      action: 'RECEIVE_FEE_PAYMENT', entityType: 'fee_payment', entityId: data.id, performedBy: req.user.id,
      newValue: { receiptNo: data.receiptNo, voucherNo: data.voucher.voucherNo, amount: a, method: b.paymentMethod, referenceNo: ref }, ip: req.ip,
    });
    res.status(201).json({ status: 'success', message: `Payment received. Receipt ${data.receiptNo}`, data });
  } catch (err) {
    await rollback(client);
    next(err); // the database also refuses an overpayment, in case two people pay at the same moment
  } finally {
    client.release();
  }
}

// ---------- GET /api/fee-payments?studentId=&voucherId=&method=&fromDate=&toDate=&page=&limit= ----------
export async function listPayments(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const ids = {};
    for (const key of ['studentId', 'voucherId']) {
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
      WHERE ($1::int IS NULL OR s.student_id = $1)
        AND ($2::int IS NULL OR p.voucher_id = $2)
        AND ($3::text IS NULL OR p.payment_method = $3)
        AND ($4::date IS NULL OR p.payment_date >= $4)
        AND ($5::date IS NULL OR p.payment_date <= $5)`;
    const params = [ids.studentId, ids.voucherId, method, req.query.fromDate ?? null, req.query.toDate ?? null];
    const total = await pool.query(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(p.amount_paid), 0) AS sum
         FROM fee_payment p JOIN fee_voucher v ON v.voucher_id = p.voucher_id JOIN student s ON s.student_id = v.student_id ${where}`,
      params
    );
    const { rows } = await pool.query(
      `${SELECT_P} ${where} ORDER BY p.payment_date DESC, p.payment_id DESC LIMIT $6 OFFSET $7`,
      [...params, limit, offset]
    );
    res.json({
      status: 'success',
      data: rows.map(formatPayment),
      totalAmount: Number(total.rows[0].sum), // of everything that matches the filters, not only this page
      pagination: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/fee-payments/:id   (the receipt) ----------
export async function getPayment(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid payment id' });
    const { rows } = await pool.query(`${SELECT_P} WHERE p.payment_id = $1`, [id]);
    if (!rows[0]) return res.status(404).json({ status: 'error', message: 'Payment not found' });
    res.json({ status: 'success', data: formatPayment(rows[0]) });
  } catch (err) {
    next(err);
  }
}