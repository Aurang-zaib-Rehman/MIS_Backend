import pool from '../config/db.js';
import { parseId, isValidDate } from '../utils/helper.js';
import { normalizeMonth } from '../controller/staffAttendanceController.js';

const TODAY = "(now() AT TIME ZONE 'Asia/Karachi')::date";
const money = (n) => Math.round(Number(n) * 100) / 100;
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 10000) / 100 : null);

// ---------- small helpers ----------
const bad = (res, message) => {
  res.status(400).json({ status: 'error', message });
  return null;
};

// ?format=csv gives a file for Excel. Default is json for the print page.
function getFormat(req, res) {
  const f = req.query.format ?? 'json';
  if (f !== 'json' && f !== 'csv') return bad(res, 'format must be json or csv');
  return f;
}

// A text cell that starts with = + - @ could run as a formula in Excel, so we put a quote in front of it
function csvCell(v) {
  if (v === null || v === undefined) return '';
  let s = String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// columns = [{ key, label }]
function sendReport(res, format, { title, filename, header, columns, rows, summary }) {
  if (format === 'csv') {
    const lines = [columns.map((c) => csvCell(c.label)).join(',')];
    for (const r of rows) lines.push(columns.map((c) => csvCell(r[c.key])).join(','));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}.csv"`);
    return res.send('\uFEFF' + lines.join('\r\n') + '\r\n');
  }
  return res.json({
    status: 'success',
    report: { title, ...header, generatedAt: new Date().toISOString(), generatedBy: res.req.user.username },
    summary,
    data: rows,
  });
}

// from/to default to: first day of this month .. today. Longest range 366 days.
async function getRange(req, res) {
  for (const k of ['fromDate', 'toDate']) {
    if (req.query[k] !== undefined && !isValidDate(req.query[k])) return bad(res, `${k} must be a real date like 2026-12-01`);
  }
  const { rows } = await pool.query(
    `SELECT COALESCE($1::date, date_trunc('month', ${TODAY})::date) AS f, COALESCE($2::date, ${TODAY}) AS t`,
    [req.query.fromDate ?? null, req.query.toDate ?? null]
  );
  const { f, t } = rows[0];
  if (f > t) return bad(res, 'fromDate cannot be after toDate');
  const days = (await pool.query('SELECT ($2::date - $1::date) AS d', [f, t])).rows[0].d;
  if (days > 365) return bad(res, 'The date range cannot be longer than 366 days');
  return { from: f, to: t };
}

function optId(req, res, key) {
  if (req.query[key] === undefined) return { value: null };
  const id = parseId(req.query[key]);
  if (!id) {
    bad(res, `Invalid ${key}`);
    return { fail: true };
  }
  return { value: id };
}

// ---------- GET /api/reports/student-attendance?fromDate=&toDate=&darjaId=&courseId=&format= ----------
// One row per student: classes, present, late, absent, leave, percent. Only held classes count (same rule as the portal).
export async function studentAttendanceReport(req, res, next) {
  try {
    const format = getFormat(req, res);
    if (!format) return;
    const dj = optId(req, res, 'darjaId');
    if (dj.fail) return;
    const co = optId(req, res, 'courseId');
    if (co.fail) return;
    const range = await getRange(req, res);
    if (!range) return;
    const { rows } = await pool.query(
      `SELECT s.student_id, s.admission_no, s.full_name,
              COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE a.status = 'Present')::int AS present,
              COUNT(*) FILTER (WHERE a.status = 'Late')::int AS late,
              COUNT(*) FILTER (WHERE a.status = 'Absent')::int AS absent,
              COUNT(*) FILTER (WHERE a.status = 'Leave')::int AS on_leave
         FROM student_attendance a
         JOIN class_session cs ON cs.class_session_id = a.class_session_id AND cs.status = 'Held'
         JOIN timetable t ON t.timetable_id = cs.timetable_id
         JOIN student s ON s.student_id = a.student_id
        WHERE cs.session_date BETWEEN $1 AND $2
          AND ($3::int IS NULL OR t.darja_id = $3)
          AND ($4::int IS NULL OR t.course_id = $4)
        GROUP BY s.student_id, s.admission_no, s.full_name
        ORDER BY s.admission_no`,
      [range.from, range.to, dj.value, co.value]
    );
    const data = rows.map((r) => ({
      studentId: r.student_id, admissionNo: r.admission_no, fullName: r.full_name,
      totalClasses: r.total, present: r.present, late: r.late, absent: r.absent, leave: r.on_leave,
      attendancePercent: pct(r.present + r.late, r.total),
    }));
    const all = data.reduce((s, r) => ({ t: s.t + r.totalClasses, ok: s.ok + r.present + r.late }), { t: 0, ok: 0 });
    sendReport(res, format, {
      title: 'Student Attendance Report',
      filename: `student-attendance-${range.from}-to-${range.to}`,
      header: { fromDate: range.from, toDate: range.to, darjaId: dj.value, courseId: co.value },
      columns: [
        { key: 'admissionNo', label: 'Admission No' }, { key: 'fullName', label: 'Name' },
        { key: 'totalClasses', label: 'Total Classes' }, { key: 'present', label: 'Present' }, { key: 'late', label: 'Late' },
        { key: 'absent', label: 'Absent' }, { key: 'leave', label: 'Leave' }, { key: 'attendancePercent', label: 'Attendance %' },
      ],
      rows: data,
      summary: { students: data.length, overallAttendancePercent: pct(all.ok, all.t) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/reports/results?examId=&format= ----------
// Published results of one exam, one row per student, with total, percentage, pass/fail and position.
// A student is only ranked when all subjects of the exam are published. Ties share the same position (1, 1, 3).
export async function resultsReport(req, res, next) {
  try {
    const format = getFormat(req, res);
    if (!format) return;
    const examId = parseId(req.query.examId);
    if (!examId) return bad(res, 'examId is required');
    const ex = await pool.query(
      `SELECT x.exam_id, x.exam_title, x.exam_type, x.start_date, d.darja_name, ses.session_name,
              (SELECT COUNT(*)::int FROM exam_subject e2 WHERE e2.exam_id = x.exam_id) AS subjects_in_exam
         FROM examination x JOIN darja d ON d.darja_id = x.darja_id JOIN academic_session ses ON ses.session_id = x.session_id
        WHERE x.exam_id = $1`,
      [examId]
    );
    if (!ex.rows[0]) return res.status(404).json({ status: 'error', message: 'Exam not found' });
    const e = ex.rows[0];
    const { rows } = await pool.query(
      `SELECT s.student_id, s.admission_no, s.full_name, c.subject_title, r.marks_obtained, r.total_marks, r.grade, es.passing_marks
         FROM exam_result r
         JOIN exam_subject es ON es.exam_id = r.exam_id AND es.course_id = r.course_id
         JOIN course c ON c.course_id = r.course_id
         JOIN student s ON s.student_id = r.student_id
        WHERE r.exam_id = $1 AND r.result_status = 'Published'
        ORDER BY s.admission_no, c.subject_title`,
      [examId]
    );
    const map = new Map();
    for (const r of rows) {
      if (!map.has(r.student_id)) map.set(r.student_id, { studentId: r.student_id, admissionNo: r.admission_no, fullName: r.full_name, subjects: [] });
      const marks = Number(r.marks_obtained);
      map.get(r.student_id).subjects.push({
        subject: r.subject_title, marksObtained: marks, totalMarks: Number(r.total_marks), grade: r.grade, passed: marks >= Number(r.passing_marks),
      });
    }
    const data = [...map.values()].map((st) => {
      const obtained = st.subjects.reduce((s, x) => s + x.marksObtained, 0);
      const total = st.subjects.reduce((s, x) => s + x.totalMarks, 0);
      const complete = st.subjects.length === e.subjects_in_exam;
      return {
        ...st, totalObtained: money(obtained), totalMarks: money(total), percentage: pct(obtained, total),
        complete, result: complete ? (st.subjects.every((x) => x.passed) ? 'Pass' : 'Fail') : 'Incomplete', position: null,
      };
    });
    const ranked = data.filter((r) => r.complete).sort((a, b) => b.percentage - a.percentage);
    ranked.forEach((r, i) => {
      r.position = i > 0 && r.percentage === ranked[i - 1].percentage ? ranked[i - 1].position : i + 1;
    });
    sendReport(res, format, {
      title: 'Exam Results Report',
      filename: `results-exam-${examId}`,
      header: { exam: { id: e.exam_id, title: e.exam_title, type: e.exam_type, startDate: e.start_date, darja: e.darja_name, session: e.session_name, subjects: e.subjects_in_exam } },
      columns: [
        { key: 'admissionNo', label: 'Admission No' }, { key: 'fullName', label: 'Name' },
        { key: 'totalObtained', label: 'Obtained' }, { key: 'totalMarks', label: 'Total' }, { key: 'percentage', label: 'Percentage' },
        { key: 'result', label: 'Result' }, { key: 'position', label: 'Position' },
      ],
      rows: data,
      summary: {
        students: data.length,
        passed: data.filter((r) => r.result === 'Pass').length,
        failed: data.filter((r) => r.result === 'Fail').length,
        incomplete: data.filter((r) => r.result === 'Incomplete').length,
      },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/reports/payroll?month=2026-12&format= ----------
// Every salary of one month (default this month). Cancelled salaries are listed but not counted in the totals.
export async function payrollReport(req, res, next) {
  try {
    const format = getFormat(req, res);
    if (!format) return;
    let month = null;
    if (req.query.month !== undefined) {
      month = normalizeMonth(req.query.month);
      if (!month) return bad(res, 'month must look like 2026-12');
    }
    const { rows } = await pool.query(
      `WITH m AS (SELECT COALESCE($1::date, date_trunc('month', ${TODAY})::date) AS d)
       SELECT to_char(m.d, 'YYYY-MM') AS month, p.payroll_id, st.staff_id, st.full_name, st.designation,
              p.basic_salary, p.bonus, p.deductions, p.advance_deduction, b.net_payable, b.total_paid, b.remaining_balance, b.status
         FROM m
         JOIN payroll p ON p.pay_month = m.d
         JOIN v_payroll_balance b ON b.payroll_id = p.payroll_id
         JOIN staff st ON st.staff_id = p.staff_id
        ORDER BY st.full_name, p.payroll_id`,
      [month]
    );
    const label = rows[0]?.month ?? (await pool.query(`SELECT to_char(COALESCE($1::date, date_trunc('month', ${TODAY})::date), 'YYYY-MM') AS m`, [month])).rows[0].m;
    const data = rows.map((r) => ({
      payrollId: r.payroll_id, staffId: r.staff_id, fullName: r.full_name, designation: r.designation,
      basicSalary: money(r.basic_salary), bonus: money(r.bonus), deductions: money(r.deductions), advanceDeduction: money(r.advance_deduction),
      netPayable: money(r.net_payable), paid: money(r.total_paid),
      remaining: r.status === 'Cancelled' ? 0 : money(r.remaining_balance), status: r.status,
    }));
    const live = data.filter((r) => r.status !== 'Cancelled');
    const sum = (k) => money(live.reduce((s, r) => s + r[k], 0));
    sendReport(res, format, {
      title: 'Payroll Report',
      filename: `payroll-${label}`,
      header: { month: label },
      columns: [
        { key: 'fullName', label: 'Name' }, { key: 'designation', label: 'Designation' }, { key: 'basicSalary', label: 'Basic' },
        { key: 'bonus', label: 'Bonus' }, { key: 'deductions', label: 'Deductions' }, { key: 'advanceDeduction', label: 'Advance' },
        { key: 'netPayable', label: 'Net Payable' }, { key: 'paid', label: 'Paid' }, { key: 'remaining', label: 'Remaining' }, { key: 'status', label: 'Status' },
      ],
      rows: data,
      summary: { salaries: live.length, cancelled: data.length - live.length, netPayable: sum('netPayable'), paid: sum('paid'), remaining: sum('remaining') },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/reports/donations?fromDate=&toDate=&donorId=&fundraisingId=&format= ----------
export async function donationsReport(req, res, next) {
  try {
    const format = getFormat(req, res);
    if (!format) return;
    const dn = optId(req, res, 'donorId');
    if (dn.fail) return;
    const fr = optId(req, res, 'fundraisingId');
    if (fr.fail) return;
    const range = await getRange(req, res);
    if (!range) return;
    const { rows } = await pool.query(
      `SELECT d.donation_id, d.receipt_no, d.donation_date, d.amount, d.payment_method, d.purpose,
              dr.donor_name, f.campaign_title
         FROM donation d
         JOIN donor dr ON dr.donor_id = d.donor_id
         LEFT JOIN fundraising f ON f.fundraising_id = d.fundraising_id
        WHERE d.donation_date BETWEEN $1 AND $2
          AND ($3::int IS NULL OR d.donor_id = $3)
          AND ($4::int IS NULL OR d.fundraising_id = $4)
        ORDER BY d.donation_date, d.donation_id`,
      [range.from, range.to, dn.value, fr.value]
    );
    const data = rows.map((r) => ({
      id: r.donation_id, receiptNo: r.receipt_no, date: r.donation_date, donor: r.donor_name,
      campaign: r.campaign_title ?? 'General (no campaign)', amount: money(r.amount), method: r.payment_method, purpose: r.purpose,
    }));
    const byCampaign = {};
    for (const r of data) byCampaign[r.campaign] = money((byCampaign[r.campaign] ?? 0) + r.amount);
    sendReport(res, format, {
      title: 'Donations Report',
      filename: `donations-${range.from}-to-${range.to}`,
      header: { fromDate: range.from, toDate: range.to },
      columns: [
        { key: 'date', label: 'Date' }, { key: 'receiptNo', label: 'Receipt No' }, { key: 'donor', label: 'Donor' },
        { key: 'campaign', label: 'Campaign' }, { key: 'amount', label: 'Amount' }, { key: 'method', label: 'Method' }, { key: 'purpose', label: 'Purpose' },
      ],
      rows: data,
      summary: { donations: data.length, totalAmount: money(data.reduce((s, r) => s + r.amount, 0)), byCampaign },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/reports/expenses?fromDate=&toDate=&categoryId=&fundedBy=&format= ----------
export async function expensesReport(req, res, next) {
  try {
    const format = getFormat(req, res);
    if (!format) return;
    const ca = optId(req, res, 'categoryId');
    if (ca.fail) return;
    const funds = ['Donation', 'Fundraising', 'Fee Collection', 'Other'];
    const fundedBy = req.query.fundedBy ?? null;
    if (fundedBy !== null && !funds.includes(fundedBy)) return bad(res, `fundedBy must be one of: ${funds.join(', ')}`);
    const range = await getRange(req, res);
    if (!range) return;
    const { rows } = await pool.query(
      `SELECT e.exp_id, e.expense_date, e.amount, e.details, e.funded_by, c.category_name
         FROM expense e JOIN expense_category c ON c.category_id = e.category_id
        WHERE e.expense_date BETWEEN $1 AND $2
          AND ($3::int IS NULL OR e.category_id = $3)
          AND ($4::text IS NULL OR e.funded_by = $4)
        ORDER BY e.expense_date, e.exp_id`,
      [range.from, range.to, ca.value, fundedBy]
    );
    const data = rows.map((r) => ({ id: r.exp_id, date: r.expense_date, category: r.category_name, details: r.details, amount: money(r.amount), fundedBy: r.funded_by }));
    const byCategory = {};
    for (const r of data) byCategory[r.category] = money((byCategory[r.category] ?? 0) + r.amount);
    sendReport(res, format, {
      title: 'Expenses Report',
      filename: `expenses-${range.from}-to-${range.to}`,
      header: { fromDate: range.from, toDate: range.to },
      columns: [
        { key: 'date', label: 'Date' }, { key: 'category', label: 'Category' }, { key: 'details', label: 'Details' },
        { key: 'amount', label: 'Amount' }, { key: 'fundedBy', label: 'Funded By' },
      ],
      rows: data,
      summary: { expenses: data.length, totalAmount: money(data.reduce((s, r) => s + r.amount, 0)), byCategory },
    });
  } catch (err) {
    next(err);
  }
}