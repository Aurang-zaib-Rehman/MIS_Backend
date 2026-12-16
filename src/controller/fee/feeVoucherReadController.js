import pool from '../../config/db.js';
import { writeAudit } from '../../audit/audit.js';
import { parseId, isPositiveIntId, isValidDate, normalizeMonth, getPagination } from '../../utils/helper.js';
import { safeRollback } from '../../utils/dbTransaction.js';
import { TODAY_PK_SQL as TODAY } from '../../utils/sqlConstants.js';
import { VOUCHER_STATUSES, SELECT_VOUCHER, formatVoucher, fetchVoucher } from './feeVoucherHelpers.js';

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
  if (b.darjaId !== undefined && !isPositiveIntId(b.darjaId)) errors.push('darjaId must be a whole number');
  if (b.studentId !== undefined && !isPositiveIntId(b.studentId)) errors.push('studentId must be a whole number');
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
    await safeRollback(client);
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
      `${SELECT_VOUCHER} ${where} ORDER BY v.academic_month DESC, s.admission_no, v.voucher_id LIMIT $7 OFFSET $8`,
      [...params, limit, offset]
    );
    res.json({
      status: 'success',
      data: rows.map(formatVoucher),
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
