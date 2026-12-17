import pool from '../../config/db.js';
import { parseId, isValidDate } from '../../utils/helper.js';
import { TODAY_PK_SQL as TODAY } from '../../utils/sqlConstants.js';
import { formatHHMM, roundMoney } from '../../utils/formatters.js';
import {
  SLOT_SQL,
  pickSession,
  sendError,
  slotFormat,
  attendancePct,
  noStaff,
} from './portalHelpers.js';

// ---------- GET /api/portal/teacher/profile ----------
export async function teacherProfile(req, res, next) {
  try {
    if (!req.user.staffId) return noStaff(res);
    const { rows } = await pool.query(
      `SELECT s.staff_id, s.full_name, s.cnic, s.contact_number, s.designation,
              s.hire_date, s.qualification, s.address, s.status,
              COALESCE(u.profile_picture, s.profile_picture) AS profile_picture
         FROM staff s
         LEFT JOIN user_account u ON u.staff_id = s.staff_id
        WHERE s.staff_id = $1`,
      [req.user.staffId]
    );
    const s = rows[0];
    res.json({
      status: 'success',
      data: {
        id: s.staff_id,
        fullName: s.full_name,
        cnic: s.cnic,
        contactNumber: s.contact_number,
        designation: s.designation,
        hireDate: s.hire_date,
        qualification: s.qualification,
        address: s.address,
        profilePicture: s.profile_picture || null,
        status: s.status,
      },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/portal/teacher/subjects?sessionId= ----------
export async function teacherSubjects(req, res, next) {
  try {
    if (!req.user.staffId) return noStaff(res);
    const ses = await pickSession(req);
    if (ses.error) return sendError(res, ses.error);

    const { rows } = await pool.query(
      `SELECT sa.assignment_id, sa.course_id, c.subject_title, sa.darja_id, d.darja_name, sa.assigned_from,
              (SELECT COUNT(*)::int
                 FROM student_enrollment e JOIN student s ON s.student_id = e.student_id
                WHERE e.status = 'Current' AND e.darja_id = sa.darja_id AND e.session_id = sa.session_id
                  AND s.status = 'Active') AS student_count
         FROM subject_assignment sa
         JOIN course c ON c.course_id = sa.course_id
         JOIN darja d ON d.darja_id = sa.darja_id
        WHERE sa.staff_id = $1 AND sa.session_id = $2 AND sa.is_active
        ORDER BY d.level_order, c.subject_title`,
      [req.user.staffId, ses.id]
    );
    res.json({
      status: 'success',
      session: { id: ses.id, name: ses.name },
      data: rows.map((r) => ({
        assignmentId: r.assignment_id,
        subject: { id: r.course_id, title: r.subject_title },
        darja: { id: r.darja_id, name: r.darja_name },
        assignedFrom: r.assigned_from,
        studentCount: r.student_count,
      })),
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/portal/teacher/timetable?sessionId= ----------
export async function teacherTimetable(req, res, next) {
  try {
    if (!req.user.staffId) return noStaff(res);
    const ses = await pickSession(req);
    if (ses.error) return sendError(res, ses.error);

    const { rows } = await pool.query(
      `${SLOT_SQL} WHERE t.staff_id = $1 AND t.session_id = $2 AND t.is_active
        ORDER BY t.day_of_week, t.start_time`,
      [req.user.staffId, ses.id]
    );
    res.json({ status: 'success', session: { id: ses.id, name: ses.name }, data: rows.map(slotFormat) });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/portal/teacher/subjects/:courseId/students?sessionId= ----------
export async function teacherSubjectStudents(req, res, next) {
  try {
    if (!req.user.staffId) return noStaff(res);
    const courseId = parseId(req.params.courseId);
    if (!courseId) return res.status(400).json({ status: 'error', message: 'Invalid subject id' });
    const ses = await pickSession(req);
    if (ses.error) return sendError(res, ses.error);

    const asg = await pool.query(
      `SELECT sa.darja_id, c.subject_title, d.darja_name
         FROM subject_assignment sa
         JOIN course c ON c.course_id = sa.course_id
         JOIN darja d ON d.darja_id = sa.darja_id
        WHERE sa.staff_id = $1 AND sa.course_id = $2 AND sa.session_id = $3 AND sa.is_active`,
      [req.user.staffId, courseId, ses.id]
    );
    if (!asg.rows[0]) {
      return res.status(403).json({ status: 'error', message: 'This subject is not assigned to you in this session' });
    }
    const a = asg.rows[0];

    const { rows } = await pool.query(
      `SELECT s.student_id, s.admission_no, s.full_name, s.contact_number,
              COUNT(x.attendance_id)::int                                    AS total,
              COUNT(x.attendance_id) FILTER (WHERE x.status = 'Present')::int AS present,
              COUNT(x.attendance_id) FILTER (WHERE x.status = 'Late')::int    AS late,
              COUNT(x.attendance_id) FILTER (WHERE x.status = 'Absent')::int  AS absent,
              COUNT(x.attendance_id) FILTER (WHERE x.status = 'Leave')::int   AS on_leave
         FROM student_enrollment e
         JOIN student s ON s.student_id = e.student_id
         LEFT JOIN (
              student_attendance x
              JOIN class_session cs ON cs.class_session_id = x.class_session_id AND cs.status = 'Held'
              JOIN timetable t ON t.timetable_id = cs.timetable_id AND t.course_id = $2 AND t.session_id = $3
         ) ON x.student_id = s.student_id
        WHERE e.status = 'Current' AND e.darja_id = $1 AND e.session_id = $3 AND s.status = 'Active'
        GROUP BY s.student_id
        ORDER BY s.admission_no`,
      [a.darja_id, courseId, ses.id]
    );

    res.json({
      status: 'success',
      session: { id: ses.id, name: ses.name },
      subject: { id: courseId, title: a.subject_title },
      darja: { id: a.darja_id, name: a.darja_name },
      data: rows.map((r) => ({
        studentId: r.student_id,
        admissionNo: r.admission_no,
        fullName: r.full_name,
        contactNumber: r.contact_number,
        attendance: {
          totalClasses: r.total,
          present: r.present,
          late: r.late,
          absent: r.absent,
          leave: r.on_leave,
          percentage: attendancePct(r.present, r.late, r.total),
        },
      })),
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/portal/teacher/attendance?month=2026-12 ----------
export async function teacherAttendance(req, res, next) {
  try {
    if (!req.user.staffId) return noStaff(res);
    let month = null;
    if (req.query.month !== undefined) {
      const m = /^(\d{4})-(\d{2})$/.exec(String(req.query.month));
      month = m && isValidDate(`${m[1]}-${m[2]}-01`) ? `${m[1]}-${m[2]}-01` : null;
      if (!month) return res.status(400).json({ status: 'error', message: 'month must look like 2026-12' });
    }
    const { rows } = await pool.query(
      `SELECT attendance_date, status, check_in, check_out,
              COALESCE($2::date, date_trunc('month', ${TODAY})::date) AS month_start
         FROM staff_attendance
        WHERE staff_id = $1
          AND attendance_date >= COALESCE($2::date, date_trunc('month', ${TODAY})::date)
          AND attendance_date < COALESCE($2::date, date_trunc('month', ${TODAY})::date) + INTERVAL '1 month'
        ORDER BY attendance_date`,
      [req.user.staffId, month]
    );
    const counts = { present: 0, late: 0, absent: 0, leave: 0 };
    for (const r of rows) counts[r.status.toLowerCase()]++;
    const start = month ?? (await pool.query(`SELECT date_trunc('month', ${TODAY})::date AS d`)).rows[0].d;
    res.json({
      status: 'success',
      month: start,
      counts,
      data: rows.map((r) => ({
        date: r.attendance_date,
        status: r.status,
        checkIn: formatHHMM(r.check_in),
        checkOut: formatHHMM(r.check_out),
      })),
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/portal/teacher/salary ----------
export async function teacherSalary(req, res, next) {
  try {
    if (!req.user.staffId) return noStaff(res);
    const r = await pool.query(
      `SELECT r.payroll_id, r.pay_month, r.basic_salary, r.bonus, r.deductions, r.advance_deduction, r.net_payable, r.status,
              COALESCE((SELECT SUM(p.amount_paid) FROM salary_payment p WHERE p.payroll_id = r.payroll_id), 0) AS paid
         FROM payroll r WHERE r.staff_id = $1 AND r.status <> 'Cancelled' ORDER BY r.pay_month DESC`,
      [req.user.staffId]
    );
    const pays = await pool.query(
      `SELECT p.payroll_id, p.payment_ref, p.amount_paid, p.payment_date, p.method
         FROM salary_payment p JOIN payroll r ON r.payroll_id = p.payroll_id
        WHERE r.staff_id = $1 AND r.status <> 'Cancelled' ORDER BY p.payment_date DESC, p.payment_id DESC`,
      [req.user.staffId]
    );
    res.json({
      status: 'success',
      data: {
        totals: {
          totalPaid: roundMoney(r.rows.reduce((s, x) => s + Number(x.paid), 0)),
          remaining: roundMoney(r.rows.reduce((s, x) => s + Number(x.net_payable) - Number(x.paid), 0)),
        },
        salaries: r.rows.map((x) => ({
          id: x.payroll_id, month: x.pay_month, basicSalary: Number(x.basic_salary),
          bonus: Number(x.bonus), deductions: Number(x.deductions), advanceDeduction: Number(x.advance_deduction),
          netPayable: Number(x.net_payable), paid: Number(x.paid),
          remaining: roundMoney(Number(x.net_payable) - Number(x.paid)), status: x.status,
        })),
        payments: pays.rows.map((x) => ({
          payrollId: x.payroll_id, paymentRef: x.payment_ref,
          amount: Number(x.amount_paid), date: x.payment_date, method: x.method,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
}
