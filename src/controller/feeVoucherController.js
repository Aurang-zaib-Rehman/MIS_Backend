import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import { parseId, isValidDate, getPagination } from '../utils/helper.js';

const isId = (n) => Number.isInteger(n) && n > 0 && n <= 2147483647;
const TODAY = "(now() AT TIME ZONE 'Asia/Karachi')::date";
const VOUCHER_STATUSES = ['Pending', 'Partial', 'Paid', 'Cancelled'];

async function rollback(client) {
  try {
    await client.query('ROLLBACK');
  } catch {
    /* ignore */
  }
}

// "2026-12" or "2026-12-01"  ->  "2026-12-01"  (null if not valid)
function normalizeMonth(v) {
  if (typeof v !== 'string') return null;
  const m = /^(\d{4})-(\d{2})(?:-01)?$/.exec(v);
  if (!m) return null;
  const s = `${m[1]}-${m[2]}-01`;
  return isValidDate(s) ? s : null;
}

const SELECT_V = `
  SELECT v.voucher_id, v.voucher_no, v.student_id, s.admission_no, s.full_name,
         v.academic_month, v.monthly_fee_amount, v.discount_amount, v.net_payable, v.due_date, v.status,
         v.structure_id, v.created_at,
         COALESCE(p.paid, 0) AS paid,
         (v.status IN ('Pending','Partial') AND v.due_date < ${TODAY}) AS overdue
    FROM fee_voucher v
    JOIN student s ON s.student_id = v.student_id
    LEFT JOIN LATERAL (SELECT SUM(amount_paid) AS paid FROM fee_payment fp WHERE fp.voucher_id = v.voucher_id) p ON true`;

const format = (r) => ({
  id: r.voucher_id,
  voucherNo: r.voucher_no,
  student: { id: r.student_id, admissionNo: r.admission_no, fullName: r.full_name },
  month: r.academic_month,
  monthlyFee: Number(r.monthly_fee_amount),
  discount: Number(r.discount_amount),
  netPayable: Number(r.net_payable),
  paid: Number(r.paid),
  outstanding: Math.round((Number(r.net_payable) - Number(r.paid)) * 100) / 100,
  dueDate: r.due_date,
  status: r.status,
  overdue: r.overdue,
  feeStructureId: r.structure_id,
});

async function fetchVoucher(db, id) {
  const { rows } = await db.query(`${SELECT_V} WHERE v.voucher_id = $1`, [id]);
  return rows[0] ? format(rows[0]) : null;
}

// ---------- POST /api/fee-vouchers/generate ----------
// body: { month: "2026-12", dueDate (optional, default the 10th), darjaId (optional), studentId (optional) }
// Makes one voucher for every ACTIVE student with a Current enrollment. Safe to run again (existing vouchers are skipped).
// Fee amount: the darja fee, else the department fee (valid in that month), else the student's own monthly fee.
export async function generateVouchers(req, res, next) {
  const b = req.body || {};
  const month = normalizeMonth(b.month);
  const errors = [];
  if (!month) errors.push('month must look like 2026-12');
  if (b.dueDate !== undefined && !isValidDate(b.dueDate)) errors.push('dueDate must be a real date like 2026-12-10');
  if (month && isValidDate(b.dueDate) && b.dueDate < month) errors.push('dueDate cannot be before the month starts');
  if (b.darjaId !== undefined && !isId(b.darjaId)) errors.push('darjaId must be a whole number');
  if (b.studentId !== undefined && !isId(b.studentId)) errors.push('studentId must be a whole number');
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const cand = await client.query(
      `SELECT s.student_id, s.admission_no, s.monthly_fee, st.structure_id, st.amount AS structure_amount,
              EXISTS (SELECT 1 FROM fee_voucher v WHERE v.student_id = s.student_id AND v.academic_month = $1::date) AS has_voucher
         FROM student s
         JOIN student_enrollment e ON e.student_id = s.student_id AND e.status = 'Current'
         LEFT JOIN LATERAL (
              SELECT f.structure_id, f.amount
                FROM fee_structure f
               WHERE f.effective_from <= $1::date AND (f.effective_to IS NULL OR f.effective_to >= $1::date)
                 AND (f.darja_id = e.darja_id OR (f.darja_id IS NULL AND f.department_id = s.department_id))
               ORDER BY (f.darja_id IS NOT NULL) DESC, f.effective_from DESC
               LIMIT 1
         ) st ON true
        WHERE s.status = 'Active'
          AND s.admission_date <= ($1::date + interval '1 month - 1 day')::date
          AND ($2::int IS NULL OR e.darja_id = $2)
          AND ($3::int IS NULL OR s.student_id = $3)
        ORDER BY s.admission_no`,
      [month, b.darjaId ?? null, b.studentId ?? null]
    );

    let existing = 0;
    const noFee = [];
    const make = [];
    for (const r of cand.rows) {
      if (r.has_voucher) {
        existing += 1;
        continue;
      }
      const amount = r.structure_amount !== null ? Number(r.structure_amount) : Number(r.monthly_fee) > 0 ? Number(r.monthly_fee) : null;
      if (amount === null) {
        noFee.push(r.admission_no);
        continue;
      }
      make.push({ studentId: r.student_id, structureId: r.structure_id, amount });
    }

    let created = 0;
    if (make.length) {
      const ins = await client.query(
        `INSERT INTO fee_voucher (student_id, structure_id, academic_month, monthly_fee_amount, due_date, created_by)
         SELECT x.student_id, x.structure_id, $4::date, x.amount, COALESCE($5::date, $4::date + 9), $6
           FROM unnest($1::int[], $2::int[], $3::numeric[]) AS x(student_id, structure_id, amount)
         ON CONFLICT (student_id, academic_month) DO NOTHING
         RETURNING voucher_id`,
        [make.map((m) => m.studentId), make.map((m) => m.structureId), make.map((m) => m.amount), month, b.dueDate ?? null, req.user.id]
      );
      created = ins.rowCount;
    }
    await client.query('COMMIT');

    await writeAudit({
      action: 'GENERATE_FEE_VOUCHERS', entityType: 'fee_voucher', performedBy: req.user.id,
      newValue: { month, created, alreadyHadVoucher: existing, noFeeSet: noFee.length, darjaId: b.darjaId ?? null, studentId: b.studentId ?? null },
      ip: req.ip,
    });
    res.status(201).json({
      status: 'success',
      message: created === 0 ? 'No new vouchers were created' : `${created} vouchers created`,
      data: {
        month,
        created,
        alreadyHadVoucher: existing,
        noFeeSet: noFee.slice(0, 50), // these students have no fee: add a fee or set the student's monthly fee
      },
    });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- GET /api/fee-vouchers?studentId=&month=&status=&darjaId=&overdue=true&q=&page=&limit= ----------
export async function listVouchers(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);
    const ids = {};
    for (const key of ['studentId', 'darjaId']) {
      ids[key] = null;
      if (req.query[key] !== undefined) {
        ids[key] = parseId(req.query[key]);
        if (!ids[key]) return res.status(400).json({ status: 'error', message: `Invalid ${key}` });
      }
    }
    let month = null;
    if (req.query.month !== undefined) {
      month = normalizeMonth(req.query.month);
      if (!month) return res.status(400).json({ status: 'error', message: 'month must look like 2026-12' });
    }
    const status = req.query.status ?? null;
    if (status !== null && !VOUCHER_STATUSES.includes(status)) {
      return res.status(400).json({ status: 'error', message: `status must be one of: ${VOUCHER_STATUSES.join(', ')}` });
    }
    let overdue = null;
    if (req.query.overdue !== undefined) {
      if (!['true', 'false'].includes(req.query.overdue)) return res.status(400).json({ status: 'error', message: 'overdue must be true or false' });
      overdue = req.query.overdue === 'true';
    }
    const q = typeof req.query.q === 'string' && req.query.q.trim() ? req.query.q.trim() : null;
    const search = q ? `%${q.replace(/[\\%_]/g, '\\$&')}%` : null;

    const where = `
      WHERE ($1::int IS NULL OR v.student_id = $1)
        AND ($2::date IS NULL OR v.academic_month = $2)
        AND ($3::text IS NULL OR v.status = $3)
        AND ($4::int IS NULL OR EXISTS (SELECT 1 FROM student_enrollment e WHERE e.student_id = v.student_id AND e.status = 'Current' AND e.darja_id = $4))
        AND ($5::boolean IS NULL OR (v.status IN ('Pending','Partial') AND v.due_date < ${TODAY}) = $5)
        AND ($6::text IS NULL OR s.full_name ILIKE $6 OR s.admission_no ILIKE $6 OR v.voucher_no ILIKE $6)`;
    const params = [ids.studentId, month, status, ids.darjaId, overdue, search];

    const total = await pool.query(
      `SELECT COUNT(*)::int AS n FROM fee_voucher v JOIN student s ON s.student_id = v.student_id ${where}`,
      params
    );
    const { rows } = await pool.query(
      `${SELECT_V} ${where} ORDER BY v.academic_month DESC, s.admission_no, v.voucher_id LIMIT $7 OFFSET $8`,
      [...params, limit, offset]
    );
    res.json({
      status: 'success',
      data: rows.map(format),
      pagination: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/fee-vouchers/:id ----------
export async function getVoucher(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid voucher id' });
    const data = await fetchVoucher(pool, id);
    if (!data) return res.status(404).json({ status: 'error', message: 'Voucher not found' });
    const pay = await pool.query(
      `SELECT payment_id, receipt_no, amount_paid, payment_date, payment_method, reference_no, remarks
         FROM fee_payment WHERE voucher_id = $1 ORDER BY payment_date, payment_id`,
      [id]
    );
    data.payments = pay.rows.map((p) => ({
      id: p.payment_id,
      receiptNo: p.receipt_no,
      amount: Number(p.amount_paid),
      date: p.payment_date,
      method: p.payment_method,
      referenceNo: p.reference_no,
      remarks: p.remarks,
    }));
    res.json({ status: 'success', data });
  } catch (err) {
    next(err);
  }
}

// ---------- PATCH /api/fee-vouchers/:id/discount ----------   body: { discountAmount, reason }
// The discount cannot be more than the fee, and the new amount to pay cannot be less than what is already paid.
export async function setDiscount(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid voucher id' });
  const b = req.body || {};
  const errors = [];
  const d = b.discountAmount;
  if (typeof d !== 'number' || !Number.isFinite(d) || d < 0 || d > 99999999.99 || Math.abs(Math.round(d * 100) - d * 100) > 1e-6) {
    errors.push('discountAmount must be a number, 0 or more (up to 2 decimals)');
  }
  const reason = typeof b.reason === 'string' ? b.reason.trim() : '';
  if (reason.length < 5 || reason.length > 300) errors.push('reason is required (5 to 300 characters)');
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query(
      `SELECT v.status, v.monthly_fee_amount, v.discount_amount,
              COALESCE((SELECT SUM(amount_paid) FROM fee_payment WHERE voucher_id = v.voucher_id), 0) AS paid
         FROM fee_voucher v WHERE v.voucher_id = $1 FOR UPDATE`,
      [id]
    );
    const v = cur.rows[0];
    if (!v) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Voucher not found' });
    }
    if (v.status === 'Cancelled') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'This voucher is cancelled' });
    }
    const fee = Number(v.monthly_fee_amount);
    if (d > fee) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: `Discount cannot be more than the fee (${fee})` });
    }
    if (fee - d < Number(v.paid)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Already paid ${Number(v.paid)}. The amount to pay cannot go below that, so the discount can be at most ${fee - Number(v.paid)}` });
    }
    if (Number(v.discount_amount) === d) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'This is already the discount. Nothing to change' });
    }
    await client.query('UPDATE fee_voucher SET discount_amount = $2 WHERE voucher_id = $1', [id, d]);
    await client.query('SELECT refresh_voucher_status($1)', [id]);
    const data = await fetchVoucher(client, id);
    await client.query('COMMIT');

    await writeAudit({
      action: 'SET_VOUCHER_DISCOUNT', entityType: 'fee_voucher', entityId: id, performedBy: req.user.id,
      oldValue: { discount: Number(v.discount_amount) }, newValue: { discount: d, reason }, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Discount saved', data });
  } catch (err) {
    await rollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- PATCH /api/fee-vouchers/:id/cancel ----------   body: { reason }
// Only a voucher with no payment can be cancelled. It stays in the records as Cancelled.
export async function cancelVoucher(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid voucher id' });
    const reason = req.body && typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
    if (reason.length < 5 || reason.length > 300) return res.status(400).json({ status: 'error', message: 'reason is required (5 to 300 characters)' });

    const upd = await pool.query(
      `UPDATE fee_voucher SET status = 'Cancelled'
        WHERE voucher_id = $1 AND status = 'Pending'
          AND NOT EXISTS (SELECT 1 FROM fee_payment WHERE voucher_id = $1)
        RETURNING voucher_id`,
      [id]
    );
    if (!upd.rows[0]) {
      const ex = await pool.query('SELECT status FROM fee_voucher WHERE voucher_id = $1', [id]);
      if (!ex.rows[0]) return res.status(404).json({ status: 'error', message: 'Voucher not found' });
      return res.status(409).json({ status: 'error', message: `Only a Pending voucher with no payment can be cancelled. This voucher is ${ex.rows[0].status}` });
    }
    await writeAudit({
      action: 'CANCEL_VOUCHER', entityType: 'fee_voucher', entityId: id, performedBy: req.user.id,
      newValue: { status: 'Cancelled', reason }, ip: req.ip,
    });
    res.json({ status: 'success', message: 'Voucher cancelled', data: await fetchVoucher(pool, id) });
  } catch (err) {
    next(err);
  }
}