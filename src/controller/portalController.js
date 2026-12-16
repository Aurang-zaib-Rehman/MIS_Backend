import pool from '../config/db.js';
import { parseId, isValidDate, getPagination } from '../utils/helper.js';

const DAY_NAMES = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const hhmm = (t) => (t ? String(t).slice(0, 5) : null);

// Uses ?sessionId=, or the Active session when it is not sent
async function pickSession(req) {
  if (req.query.sessionId !== undefined) {
    const id = parseId(req.query.sessionId);
    if (!id) return { error: [400, 'Invalid sessionId'] };
    const r = await pool.query('SELECT session_id, session_name FROM academic_session WHERE session_id = $1', [id]);
    return r.rows[0] ? { id: r.rows[0].session_id, name: r.rows[0].session_name } : { error: [404, 'Session not found'] };
  }
  const r = await pool.query("SELECT session_id, session_name FROM academic_session WHERE status = 'Active'");
  return r.rows[0]
    ? { id: r.rows[0].session_id, name: r.rows[0].session_name }
    : { error: [409, 'There is no Active session right now'] };
}

const sendError = (res, [status, message]) => res.status(status).json({ status: 'error', message });

const slotFormat = (r) => ({
  id: r.timetable_id,
  dayOfWeek: r.day_of_week,
  dayName: DAY_NAMES[r.day_of_week],
  periodNumber: r.period_number,
  startTime: hhmm(r.start_time),
  endTime: hhmm(r.end_time),
  darja: { id: r.darja_id, name: r.darja_name },
  subject: { id: r.course_id, title: r.subject_title },
  teacher: { id: r.staff_id, fullName: r.teacher_name },
  room: { id: r.room_id, name: r.room_name },
});

const SLOT_SQL = `
  SELECT t.timetable_id, t.day_of_week, t.period_number, t.start_time, t.end_time,
         t.darja_id, d.darja_name, t.course_id, c.subject_title,
         t.staff_id, st.full_name AS teacher_name, t.room_id, r.room_name
    FROM timetable t
    JOIN darja d  ON d.darja_id = t.darja_id
    JOIN course c ON c.course_id = t.course_id
    JOIN staff st ON st.staff_id = t.staff_id
    JOIN room r   ON r.room_id = t.room_id`;

const pct = (present, late, total) => (total === 0 ? null : Math.round((10000 * (present + late)) / total) / 100);

// =====================================================================
// TEACHER
// =====================================================================

// ---------- GET /api/portal/teacher/profile ----------
export async function teacherProfile(req, res, next) {
  try {
    if (!req.user.staffId) return res.status(403).json({ status: 'error', message: 'No staff profile is linked to this account' });
    const { rows } = await pool.query(
      `SELECT staff_id, full_name, cnic, contact_number, designation, hire_date, qualification, address, profile_picture, status
         FROM staff WHERE staff_id = $1`,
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
        profilePicture: s.profile_picture,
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
    if (!req.user.staffId) return res.status(403).json({ status: 'error', message: 'No staff profile is linked to this account' });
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
    if (!req.user.staffId) return res.status(403).json({ status: 'error', message: 'No staff profile is linked to this account' });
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
// Only for a subject that is assigned to this teacher. Shows the students and their attendance in this subject.
export async function teacherSubjectStudents(req, res, next) {
  try {
    if (!req.user.staffId) return res.status(403).json({ status: 'error', message: 'No staff profile is linked to this account' });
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
              COUNT(x.attendance_id)::int                              AS total,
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
          percentage: pct(r.present, r.late, r.total),
        },
      })),
    });
  } catch (err) {
    next(err);
  }
}

// =====================================================================
// STUDENT
// =====================================================================

async function currentEnrollment(studentId) {
  const { rows } = await pool.query(
    `SELECT e.enrollment_id, e.darja_id, d.darja_name, e.session_id, ses.session_name, e.enrollment_date, e.promotion_status
       FROM student_enrollment e
       JOIN darja d ON d.darja_id = e.darja_id
       JOIN academic_session ses ON ses.session_id = e.session_id
      WHERE e.student_id = $1 AND e.status = 'Current'`,
    [studentId]
  );
  return rows[0] || null;
}

const noStudent = (res) => res.status(403).json({ status: 'error', message: 'No student profile is linked to this account' });
const noEnrollment = (res) => res.status(409).json({ status: 'error', message: 'You have no current enrollment' });

// ---------- GET /api/portal/student/profile ----------
export async function studentProfile(req, res, next) {
  try {
    if (!req.user.studentId) return noStudent(res);
    const { rows } = await pool.query(
      `SELECT s.student_id, s.admission_no, s.full_name, s.date_of_birth, s.admission_date, s.current_address,
              s.permanent_address, s.cnic_form_b, s.contact_number, s.emergency_contact, s.status, s.profile_picture,
              dep.department_name, g.full_name AS guardian_name, g.relationship, g.contact_number AS guardian_contact,
              g.occupation AS guardian_occupation, g.address AS guardian_address
         FROM student s
         JOIN department dep ON dep.department_id = s.department_id
         JOIN guardian g ON g.guardian_id = s.guardian_id
        WHERE s.student_id = $1`,
      [req.user.studentId]
    );
    const s = rows[0];
    const enr = await currentEnrollment(req.user.studentId);
    res.json({
      status: 'success',
      data: {
        id: s.student_id,
        admissionNo: s.admission_no,
        fullName: s.full_name,
        dateOfBirth: s.date_of_birth,
        admissionDate: s.admission_date,
        currentAddress: s.current_address,
        permanentAddress: s.permanent_address,
        cnicFormB: s.cnic_form_b,
        contactNumber: s.contact_number,
        emergencyContact: s.emergency_contact,
        status: s.status,
        profilePicture: s.profile_picture,
        department: s.department_name,
        guardian: {
          fullName: s.guardian_name,
          relationship: s.relationship,
          contactNumber: s.guardian_contact,
          occupation: s.guardian_occupation ?? null,
          address: s.guardian_address ?? null,
        },
        currentEnrollment: enr
          ? {
              darja: { id: enr.darja_id, name: enr.darja_name },
              session: { id: enr.session_id, name: enr.session_name },
              enrollmentDate: enr.enrollment_date,
              promotionStatus: enr.promotion_status,
            }
          : null,
      },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/portal/student/subjects ----------
export async function studentSubjects(req, res, next) {
  try {
    if (!req.user.studentId) return noStudent(res);
    const enr = await currentEnrollment(req.user.studentId);
    if (!enr) return noEnrollment(res);

    const { rows } = await pool.query(
      `SELECT c.course_id, c.subject_title, c.credit_hours, st.full_name AS teacher_name
         FROM course c
         LEFT JOIN subject_assignment sa
                ON sa.course_id = c.course_id AND sa.session_id = $2 AND sa.is_active
         LEFT JOIN staff st ON st.staff_id = sa.staff_id
        WHERE c.darja_id = $1 AND c.status = 'Active'
        ORDER BY c.subject_title`,
      [enr.darja_id, enr.session_id]
    );
    res.json({
      status: 'success',
      darja: { id: enr.darja_id, name: enr.darja_name },
      session: { id: enr.session_id, name: enr.session_name },
      data: rows.map((r) => ({
        id: r.course_id,
        title: r.subject_title,
        creditHours: r.credit_hours === null ? null : Number(r.credit_hours),
        teacher: r.teacher_name,
      })),
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/portal/student/timetable ----------
export async function studentTimetable(req, res, next) {
  try {
    if (!req.user.studentId) return noStudent(res);
    const enr = await currentEnrollment(req.user.studentId);
    if (!enr) return noEnrollment(res);

    const { rows } = await pool.query(
      `${SLOT_SQL} WHERE t.darja_id = $1 AND t.session_id = $2 AND t.is_active
        ORDER BY t.day_of_week, t.start_time`,
      [enr.darja_id, enr.session_id]
    );
    res.json({
      status: 'success',
      darja: { id: enr.darja_id, name: enr.darja_name },
      session: { id: enr.session_id, name: enr.session_name },
      data: rows.map(slotFormat),
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/portal/student/attendance?sessionId=&courseId=&fromDate=&toDate=&page=&limit= ----------
// Gives the percentage (Present + Late out of all taken classes), a summary per subject, and the class-by-class history.
export async function studentAttendance(req, res, next) {
  try {
    if (!req.user.studentId) return noStudent(res);
    const ses = await pickSession(req);
    if (ses.error) return sendError(res, ses.error);

    let courseId = null;
    if (req.query.courseId !== undefined) {
      courseId = parseId(req.query.courseId);
      if (!courseId) return res.status(400).json({ status: 'error', message: 'Invalid courseId' });
    }
    for (const key of ['fromDate', 'toDate']) {
      if (req.query[key] !== undefined && !isValidDate(req.query[key])) {
        return res.status(400).json({ status: 'error', message: `${key} must be a real date like 2026-04-06` });
      }
    }
    const { page, limit, offset } = getPagination(req.query);

    const from = `
      FROM student_attendance a
      JOIN class_session cs ON cs.class_session_id = a.class_session_id AND cs.status = 'Held'
      JOIN timetable t ON t.timetable_id = cs.timetable_id
      JOIN course c ON c.course_id = t.course_id`;
    const where = `
      WHERE a.student_id = $1 AND t.session_id = $2
        AND ($3::int IS NULL OR t.course_id = $3)
        AND ($4::date IS NULL OR cs.session_date >= $4)
        AND ($5::date IS NULL OR cs.session_date <= $5)`;
    const params = [req.user.studentId, ses.id, courseId, req.query.fromDate ?? null, req.query.toDate ?? null];

    const sum = await pool.query(
      `SELECT t.course_id, c.subject_title,
              COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE a.status = 'Present')::int AS present,
              COUNT(*) FILTER (WHERE a.status = 'Late')::int    AS late,
              COUNT(*) FILTER (WHERE a.status = 'Absent')::int  AS absent,
              COUNT(*) FILTER (WHERE a.status = 'Leave')::int   AS on_leave
         ${from} ${where}
        GROUP BY t.course_id, c.subject_title
        ORDER BY c.subject_title`,
      params
    );
    const all = sum.rows.reduce(
      (o, r) => ({
        total: o.total + r.total,
        present: o.present + r.present,
        late: o.late + r.late,
        absent: o.absent + r.absent,
        leave: o.leave + r.on_leave,
      }),
      { total: 0, present: 0, late: 0, absent: 0, leave: 0 }
    );

    const hist = await pool.query(
      `SELECT cs.class_session_id, cs.session_date, t.start_time, t.end_time, t.course_id, c.subject_title,
              a.status, a.is_auto_converted, a.original_status, a.conversion_reason
         ${from} ${where}
        ORDER BY cs.session_date DESC, t.start_time DESC, cs.class_session_id DESC
        LIMIT $6 OFFSET $7`,
      [...params, limit, offset]
    );

    res.json({
      status: 'success',
      session: { id: ses.id, name: ses.name },
      data: {
        overall: {
          totalClasses: all.total,
          present: all.present,
          late: all.late,
          absent: all.absent,
          leave: all.leave,
          percentage: pct(all.present, all.late, all.total),
        },
        bySubject: sum.rows.map((r) => ({
          subject: { id: r.course_id, title: r.subject_title },
          totalClasses: r.total,
          present: r.present,
          late: r.late,
          absent: r.absent,
          leave: r.on_leave,
          percentage: pct(r.present, r.late, r.total),
        })),
        history: hist.rows.map((r) => ({
          classId: r.class_session_id,
          date: r.session_date,
          startTime: hhmm(r.start_time),
          endTime: hhmm(r.end_time),
          subject: { id: r.course_id, title: r.subject_title },
          status: r.status,
          changedBySystem: r.is_auto_converted,
          originalStatus: r.original_status,
          reason: r.conversion_reason,
        })),
        pagination: { page, limit, total: all.total, totalPages: Math.ceil(all.total / limit) },
      },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/portal/student/results?examId=&sessionId= ----------
// Only PUBLISHED marks. Grouped by exam. Shows all past exams too (exam history).
export async function studentResults(req, res, next) {
  try {
    if (!req.user.studentId) return noStudent(res);
    let examId = null;
    let sessionId = null;
    if (req.query.examId !== undefined) {
      examId = parseId(req.query.examId);
      if (!examId) return res.status(400).json({ status: 'error', message: 'Invalid examId' });
    }
    if (req.query.sessionId !== undefined) {
      sessionId = parseId(req.query.sessionId);
      if (!sessionId) return res.status(400).json({ status: 'error', message: 'Invalid sessionId' });
    }

    const { rows } = await pool.query(
      `SELECT x.exam_id, x.exam_title, x.exam_type, x.start_date, x.session_id, ses.session_name,
              x.darja_id, d.darja_name,
              (SELECT COUNT(*)::int FROM exam_subject e2 WHERE e2.exam_id = x.exam_id) AS subjects_in_exam,
              r.course_id, c.subject_title, r.marks_obtained, r.total_marks, r.grade, es.passing_marks, r.published_at
         FROM exam_result r
         JOIN examination x ON x.exam_id = r.exam_id
         JOIN exam_subject es ON es.exam_id = r.exam_id AND es.course_id = r.course_id
         JOIN course c ON c.course_id = r.course_id
         JOIN darja d ON d.darja_id = x.darja_id
         JOIN academic_session ses ON ses.session_id = x.session_id
        WHERE r.student_id = $1 AND r.result_status = 'Published'
          AND ($2::int IS NULL OR x.exam_id = $2)
          AND ($3::int IS NULL OR x.session_id = $3)
        ORDER BY x.start_date DESC, x.exam_id DESC, c.subject_title`,
      [req.user.studentId, examId, sessionId]
    );

    const exams = new Map();
    for (const r of rows) {
      if (!exams.has(r.exam_id)) {
        exams.set(r.exam_id, {
          examId: r.exam_id,
          title: r.exam_title,
          type: r.exam_type,
          startDate: r.start_date,
          session: { id: r.session_id, name: r.session_name },
          darja: { id: r.darja_id, name: r.darja_name },
          subjectsInExam: r.subjects_in_exam,
          subjects: [],
        });
      }
      const marks = Number(r.marks_obtained);
      exams.get(r.exam_id).subjects.push({
        subject: { id: r.course_id, title: r.subject_title },
        marksObtained: marks,
        totalMarks: Number(r.total_marks),
        grade: r.grade,
        passed: marks >= Number(r.passing_marks),
        publishedAt: r.published_at,
      });
    }

    const data = [...exams.values()].map((e) => {
      const obtained = e.subjects.reduce((s, x) => s + x.marksObtained, 0);
      const total = e.subjects.reduce((s, x) => s + x.totalMarks, 0);
      const complete = e.subjects.length === e.subjectsInExam;
      return {
        examId: e.examId,
        title: e.title,
        type: e.type,
        startDate: e.startDate,
        session: e.session,
        darja: e.darja,
        subjects: e.subjects,
        totalObtained: Math.round(obtained * 100) / 100,
        totalMarks: total,
        percentage: total === 0 ? null : Math.round((10000 * obtained) / total) / 100,
        // the final result is shown only when every subject of the exam is published
        result: complete ? (e.subjects.every((x) => x.passed) ? 'Pass' : 'Fail') : 'Pending',
      };
    });
    res.json({ status: 'success', data });
  } catch (err) {
    next(err);
  }
}


// ---------- GET /api/portal/student/fees ----------
// The student's own fee vouchers (with paid and balance), his payments (receipts), and the totals.
export async function studentFees(req, res, next) {
  try {
    if (!req.user.studentId) return noStudent(res);
    const TODAY = "(now() AT TIME ZONE 'Asia/Karachi')::date";

    const v = await pool.query(
      `SELECT b.voucher_id, b.voucher_no, b.academic_month, b.due_date, b.net_payable, b.total_paid, b.outstanding, b.status,
              fv.monthly_fee_amount, fv.discount_amount, (b.status IN ('Pending','Partial') AND b.due_date < ${TODAY}) AS overdue
         FROM v_fee_voucher_balance b
         JOIN fee_voucher fv ON fv.voucher_id = b.voucher_id
        WHERE b.student_id = $1
        ORDER BY b.academic_month DESC`,
      [req.user.studentId]
    );
    const p = await pool.query(
      `SELECT p.payment_id, p.receipt_no, p.amount_paid, p.payment_date, p.payment_method, p.reference_no, v.voucher_no, v.academic_month
         FROM fee_payment p JOIN fee_voucher v ON v.voucher_id = p.voucher_id
        WHERE v.student_id = $1
        ORDER BY p.payment_date DESC, p.payment_id DESC`,
      [req.user.studentId]
    );

    const open = v.rows.filter((r) => r.status === 'Pending' || r.status === 'Partial');
    const round = (n) => Math.round(n * 100) / 100;
    res.json({
      status: 'success',
      data: {
        totals: {
          totalOutstanding: round(open.reduce((s, r) => s + Number(r.outstanding), 0)),
          overdueAmount: round(open.filter((r) => r.overdue).reduce((s, r) => s + Number(r.outstanding), 0)),
          totalPaid: round(p.rows.reduce((s, r) => s + Number(r.amount_paid), 0)),
        },
        vouchers: v.rows.map((r) => ({
          id: r.voucher_id,
          voucherNo: r.voucher_no,
          month: r.academic_month,
          monthlyFee: Number(r.monthly_fee_amount),
          discount: Number(r.discount_amount),
          netPayable: Number(r.net_payable),
          paid: Number(r.total_paid),
          outstanding: Number(r.outstanding),
          dueDate: r.due_date,
          status: r.status,
          overdue: r.overdue,
        })),
        payments: p.rows.map((r) => ({
          id: r.payment_id,
          receiptNo: r.receipt_no,
          amount: Number(r.amount_paid),
          date: r.payment_date,
          method: r.payment_method,
          referenceNo: r.reference_no,
          voucherNo: r.voucher_no,
          month: r.academic_month,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/portal/teacher/attendance?month=2026-12 ----------
// The teacher's own attendance for a month (default: this month) with the counts.
export async function teacherAttendance(req, res, next) {
  try {
    if (!req.user.staffId) return res.status(403).json({ status: 'error', message: 'No staff profile is linked to this account' });
    const TODAY = "(now() AT TIME ZONE 'Asia/Karachi')::date";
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
        checkIn: r.check_in ? String(r.check_in).slice(0, 5) : null,
        checkOut: r.check_out ? String(r.check_out).slice(0, 5) : null,
      })),
    });
  } catch (err) {
    next(err);
  }
}


// ---------- GET /api/portal/teacher/salary ----------
// The teacher's own salary lines (newest first) with what was paid. Cancelled lines are not shown.
export async function teacherSalary(req, res, next) {
  try {
    if (!req.user.staffId) return res.status(403).json({ status: 'error', message: 'No staff profile is linked to this account' });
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
    const round = (n) => Math.round(n * 100) / 100;
    res.json({
      status: 'success',
      data: {
        totals: {
          totalPaid: round(r.rows.reduce((s, x) => s + Number(x.paid), 0)),
          remaining: round(r.rows.reduce((s, x) => s + Number(x.net_payable) - Number(x.paid), 0)),
        },
        salaries: r.rows.map((x) => ({
          id: x.payroll_id,
          month: x.pay_month,
          basicSalary: Number(x.basic_salary),
          bonus: Number(x.bonus),
          deductions: Number(x.deductions),
          advanceDeduction: Number(x.advance_deduction),
          netPayable: Number(x.net_payable),
          paid: Number(x.paid),
          remaining: round(Number(x.net_payable) - Number(x.paid)),
          status: x.status,
        })),
        payments: pays.rows.map((x) => ({
          payrollId: x.payroll_id,
          paymentRef: x.payment_ref,
          amount: Number(x.amount_paid),
          date: x.payment_date,
          method: x.method,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/portal/student/competitions ----------
// The competitions this student joined. Score and position are shown only after the results are Published.
export async function studentCompetitions(req, res, next) {
  try {
    if (!req.user.studentId) return noStudent(res);
    const { rows } = await pool.query(
      `SELECT c.competition_id, c.title, c.competition_date, c.level_category, c.max_marks, c.scoring_policy, c.status AS competition_status,
              p.group_name, p.status AS my_status, p.final_score, p.position_secured,
              (SELECT COUNT(*)::int FROM competition_participation x WHERE x.competition_id = c.competition_id AND x.status <> 'Withdrawn') AS participants
         FROM competition_participation p JOIN competition c ON c.competition_id = p.competition_id
        WHERE p.student_id = $1
        ORDER BY c.competition_date DESC, c.competition_id DESC`,
      [req.user.studentId]
    );
    res.json({
      status: 'success',
      data: rows.map((r) => {
        const out = r.competition_status === 'Published' && r.my_status === 'Published';
        return {
          competitionId: r.competition_id,
          title: r.title,
          date: r.competition_date,
          levelCategory: r.level_category,
          maxMarks: Number(r.max_marks),
          scoringPolicy: r.scoring_policy,
          competitionStatus: r.competition_status,
          myStatus: r.my_status,
          groupName: r.group_name,
          participants: r.participants,
          finalScore: out && r.final_score !== null ? Number(r.final_score) : null,
          position: out ? r.position_secured : null,
        };
      }),
    });
  } catch (err) {
    next(err);
  }
}