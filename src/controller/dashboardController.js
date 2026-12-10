import pool from '../config/db.js';
import { normalizeMonth } from '../controller/staffAttendanceController.js';

const TODAY = "(now() AT TIME ZONE 'Asia/Karachi')::date";
const money = (n) => Math.round(Number(n) * 100) / 100;

// ---------- GET /api/dashboard?month=2026-12 ----------
// One page of main numbers for the admin. "month" is optional (default = this month).
// Everything is read-only. The "today" numbers always mean today; the "month" numbers use the chosen month.
export async function adminDashboard(req, res, next) {
  try {
    let month = null;
    if (req.query.month !== undefined) {
      month = normalizeMonth(req.query.month);
      if (!month) return res.status(400).json({ status: 'error', message: 'month must look like 2026-12' });
    }
    const MONTH = `COALESCE($1::date, date_trunc('month', ${TODAY})::date)`;
    const NEXT = `(${MONTH} + INTERVAL '1 month')::date`;
    const q = (sql, params = []) => pool.query(sql, params);

    const [info, stu, stf, stuAtt, stfAtt, fees, over, pay, led, bal, camp, comp, ann, events, exits] = await Promise.all([
      q(`SELECT ${TODAY} AS today, to_char(${MONTH}, 'YYYY-MM') AS month`, [month]),
      q(`SELECT COUNT(*) FILTER (WHERE status = 'Active')::int AS active,
                COUNT(*) FILTER (WHERE status = 'Suspended')::int AS suspended,
                COUNT(*) FILTER (WHERE status = 'Graduated')::int AS graduated,
                COUNT(*) FILTER (WHERE status = 'Withdrawn')::int AS withdrawn,
                COUNT(*) FILTER (WHERE status = 'Discontinued')::int AS discontinued,
                COUNT(*) FILTER (WHERE admission_date >= ${MONTH} AND admission_date < ${NEXT})::int AS admitted_in_month,
                COUNT(*)::int AS total
           FROM student`, [month]),
      q(`SELECT COUNT(*) FILTER (WHERE status = 'Active')::int AS active,
                COUNT(*) FILTER (WHERE status <> 'Active')::int AS not_active,
                COUNT(*)::int AS total
           FROM staff`),
      q(`SELECT COUNT(DISTINCT cs.class_session_id)::int AS classes,
                COUNT(a.attendance_id) FILTER (WHERE a.status = 'Present')::int AS present,
                COUNT(a.attendance_id) FILTER (WHERE a.status = 'Absent')::int AS absent,
                COUNT(a.attendance_id) FILTER (WHERE a.status = 'Late')::int AS late,
                COUNT(a.attendance_id) FILTER (WHERE a.status = 'Leave')::int AS leave
           FROM class_session cs
           LEFT JOIN student_attendance a ON a.class_session_id = cs.class_session_id
          WHERE cs.session_date = ${TODAY} AND cs.status <> 'Cancelled'`),
      q(`SELECT COUNT(*) FILTER (WHERE a.status = 'Present')::int AS present,
                COUNT(*) FILTER (WHERE a.status = 'Absent')::int AS absent,
                COUNT(*) FILTER (WHERE a.status = 'Late')::int AS late,
                COUNT(*) FILTER (WHERE a.status = 'Leave')::int AS leave,
                COUNT(*) FILTER (WHERE a.staff_id IS NULL)::int AS not_marked
           FROM staff s
           LEFT JOIN staff_attendance a ON a.staff_id = s.staff_id AND a.attendance_date = ${TODAY}
          WHERE s.status = 'Active'`),
      q(`SELECT COALESCE(SUM(net_payable) FILTER (WHERE status <> 'Cancelled'), 0) AS billed,
                COALESCE(SUM(total_paid) FILTER (WHERE status <> 'Cancelled'), 0) AS paid,
                COALESCE(SUM(outstanding) FILTER (WHERE status IN ('Pending','Partial')), 0) AS outstanding,
                COUNT(*) FILTER (WHERE status <> 'Cancelled')::int AS vouchers,
                COUNT(*) FILTER (WHERE status = 'Paid')::int AS paid_vouchers
           FROM v_fee_voucher_balance WHERE academic_month >= ${MONTH} AND academic_month < ${NEXT}`, [month]),
      q(`SELECT COUNT(*)::int AS n, COUNT(DISTINCT student_id)::int AS students, COALESCE(SUM(outstanding), 0) AS amount
           FROM v_fee_voucher_balance WHERE status IN ('Pending','Partial') AND due_date < ${TODAY}`),
      q(`SELECT COUNT(*) FILTER (WHERE status <> 'Cancelled')::int AS count,
                COALESCE(SUM(net_payable) FILTER (WHERE status <> 'Cancelled'), 0) AS net_payable,
                COALESCE(SUM(total_paid) FILTER (WHERE status <> 'Cancelled'), 0) AS paid,
                COALESCE(SUM(remaining_balance) FILTER (WHERE status IN ('Generated','Partially Paid')), 0) AS remaining
           FROM v_payroll_balance WHERE pay_month >= ${MONTH} AND pay_month < ${NEXT}`, [month]),
      q(`SELECT txn_type, direction, COALESCE(SUM(amount), 0) AS sum
           FROM v_fund_ledger WHERE txn_date >= ${MONTH} AND txn_date < ${NEXT} GROUP BY txn_type, direction`, [month]),
      q(`SELECT COALESCE(SUM(amount) FILTER (WHERE direction = 'IN'), 0) AS money_in,
                COALESCE(SUM(amount) FILTER (WHERE direction = 'OUT'), 0) AS money_out FROM v_fund_ledger`),
      q(`SELECT COUNT(*) FILTER (WHERE status = 'Active')::int AS active,
                COALESCE(SUM(target_amount) FILTER (WHERE status = 'Active'), 0) AS target,
                COALESCE(SUM(collected_amount) FILTER (WHERE status = 'Active'), 0) AS collected
           FROM v_fundraising_progress`),
      q(`SELECT COUNT(*) FILTER (WHERE status = 'Upcoming')::int AS upcoming,
                COUNT(*) FILTER (WHERE status = 'Ongoing')::int AS ongoing,
                COUNT(*) FILTER (WHERE status = 'Completed')::int AS waiting_to_publish
           FROM competition`),
      q(`SELECT COUNT(*)::int AS active FROM announcement WHERE expiry_date IS NULL OR expiry_date >= ${TODAY}`),
      q(`SELECT event_id, title, event_type, start_date, end_date FROM academic_calendar_event
          WHERE end_date >= ${TODAY} ORDER BY start_date, event_id LIMIT 5`),
      q(`SELECT COUNT(*)::int AS n FROM exit_record WHERE exit_date >= ${MONTH} AND exit_date < ${NEXT}`, [month]),
    ]);

    const s = stu.rows[0];
    const sa = stuAtt.rows[0];
    const fa = stfAtt.rows[0];
    const f = fees.rows[0];
    const p = pay.rows[0];
    const ledger = (type, dir) => money(led.rows.find((r) => r.txn_type === type && r.direction === dir)?.sum ?? 0);
    const feeIn = ledger('Fee payment', 'IN');
    const donIn = ledger('Donation', 'IN');
    const expOut = ledger('Expense', 'OUT');
    const salOut = ledger('Salary payment', 'OUT');
    const marked = sa.present + sa.absent + sa.late + sa.leave;
    const staffMarked = fa.present + fa.absent + fa.late + fa.leave;

    res.json({
      status: 'success',
      data: {
        today: info.rows[0].today,
        month: info.rows[0].month,
        students: {
          total: s.total, active: s.active, suspended: s.suspended, graduated: s.graduated,
          withdrawn: s.withdrawn, discontinued: s.discontinued,
          admittedInMonth: s.admitted_in_month, leftInMonth: exits.rows[0].n,
        },
        staff: { total: stf.rows[0].total, active: stf.rows[0].active, notActive: stf.rows[0].not_active },
        todayStudentAttendance: {
          classes: sa.classes, present: sa.present, absent: sa.absent, late: sa.late, leave: sa.leave, marked,
          presentPercent: marked ? Math.round(((sa.present + sa.late) / marked) * 1000) / 10 : null,
        },
        todayStaffAttendance: {
          present: fa.present, absent: fa.absent, late: fa.late, leave: fa.leave, notMarked: fa.not_marked,
          presentPercent: staffMarked ? Math.round(((fa.present + fa.late) / staffMarked) * 1000) / 10 : null,
        },
        fees: {
          vouchers: f.vouchers, paidVouchers: f.paid_vouchers,
          billed: money(f.billed), collected: money(f.paid), outstanding: money(f.outstanding),
          collectedPercent: Number(f.billed) > 0 ? Math.round((Number(f.paid) / Number(f.billed)) * 1000) / 10 : null,
          overdue: { vouchers: over.rows[0].n, students: over.rows[0].students, amount: money(over.rows[0].amount) },
        },
        payroll: { count: p.count, netPayable: money(p.net_payable), paid: money(p.paid), remaining: money(p.remaining) },
        money: {
          month: {
            feePayments: feeIn, donations: donIn, expenses: expOut, salaries: salOut,
            moneyIn: money(feeIn + donIn), moneyOut: money(expOut + salOut), net: money(feeIn + donIn - expOut - salOut),
          },
          fundBalance: money(Number(bal.rows[0].money_in) - Number(bal.rows[0].money_out)),
        },
        fundraising: { activeCampaigns: camp.rows[0].active, target: money(camp.rows[0].target), collected: money(camp.rows[0].collected) },
        competitions: { upcoming: comp.rows[0].upcoming, ongoing: comp.rows[0].ongoing, waitingToPublish: comp.rows[0].waiting_to_publish },
        activeAnnouncements: ann.rows[0].active,
        upcomingEvents: events.rows.map((e) => ({ id: e.event_id, title: e.title, eventType: e.event_type, startDate: e.start_date, endDate: e.end_date })),
      },
    });
  } catch (err) {
    next(err);
  }
}