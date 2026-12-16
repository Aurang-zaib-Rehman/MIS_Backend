import { TODAY_PK_SQL as TODAY } from '../../utils/sqlConstants.js';
import { roundMoney } from '../../utils/formatters.js';

export const VOUCHER_STATUSES = ['Pending', 'Partial', 'Paid', 'Cancelled'];

export const SELECT_VOUCHER = `
  SELECT v.voucher_id, v.voucher_no, v.student_id, s.admission_no, s.full_name,
         v.academic_month, v.monthly_fee_amount, v.discount_amount, v.net_payable, v.due_date, v.status,
         v.structure_id, v.created_at,
         COALESCE(p.paid, 0) AS paid,
         (v.status IN ('Pending','Partial') AND v.due_date < ${TODAY}) AS overdue
    FROM fee_voucher v
    JOIN student s ON s.student_id = v.student_id
    LEFT JOIN LATERAL (SELECT SUM(amount_paid) AS paid FROM fee_payment fp WHERE fp.voucher_id = v.voucher_id) p ON true`;

export const formatVoucher = (r) => ({
  id: r.voucher_id,
  voucherNo: r.voucher_no,
  student: { id: r.student_id, admissionNo: r.admission_no, fullName: r.full_name },
  month: r.academic_month,
  monthlyFee: Number(r.monthly_fee_amount),
  discount: Number(r.discount_amount),
  netPayable: Number(r.net_payable),
  paid: Number(r.paid),
  outstanding: roundMoney(Number(r.net_payable) - Number(r.paid)),
  dueDate: r.due_date,
  status: r.status,
  overdue: r.overdue,
  feeStructureId: r.structure_id,
});

export async function fetchVoucher(db, id) {
  const { rows } = await db.query(`${SELECT_VOUCHER} WHERE v.voucher_id = $1`, [id]);
  return rows[0] ? formatVoucher(rows[0]) : null;
}
