import pool from '../../config/db.js';
import { writeAudit } from '../../audit/audit.js';
import { parseId } from '../../utils/helper.js';
import { safeRollback } from '../../utils/dbTransaction.js';
import { fetchVoucher } from './feeVoucherHelpers.js';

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
    await safeRollback(client);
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
