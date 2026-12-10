import pool from '../config/db.js';

const TODAY = "(now() AT TIME ZONE 'Asia/Karachi')::date";
const DAY_NAMES = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const hhmm = (t) => (t ? String(t).slice(0, 5) : null);
const money = (n) => Math.round(Number(n) * 100) / 100;
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 10000) / 100 : null);

// Today + the Active session (session can be missing, then the class lists are just empty)
async function basics() {
  const t = await pool.query(`SELECT ${TODAY} AS today, EXTRACT(ISODOW FROM ${TODAY})::int AS dow`);
  const s = await pool.query("SELECT session_id, session_name FROM academic_session WHERE status = 'Active'");
  return { today: t.rows[0].today, dow: t.rows[0].dow, session: s.rows[0] ?? null };
}

// latest 5 notices for this group + next 5 calendar events (same for teacher and student)
async function noticesAndEvents(group) {
  const [ann, ev] = await Promise.all([
    pool.query(
      `SELECT announcement_id, title, content, published_at, expiry_date FROM announcement
        WHERE target_audience IN ('All', $1) AND (expiry_date IS NULL OR expiry_date >= ${TODAY})
        ORDER BY published_at DESC, announcement_id DESC LIMIT 5`,
      [group]
    ),
    pool.query(
      `SELECT event_id, title, event_type, start_date, end_date FROM academic_calendar_event
        WHERE end_date >= ${TODAY} ORDER BY start_date, event_id LIMIT 5`
    ),
  ]);
  return {
    announcements: ann.rows.map((r) => ({ id: r.announcement_id, title: r.title, content: r.content, publishedAt: r.published_at, expiryDate: r.expiry_date })),
    upcomingEvents: ev.rows.map((e) => ({ id: e.event_id, title: e.title, eventType: e.event_type, startDate: e.start_date, endDate: e.end_date })),
  };
}

// ---------- GET /api/portal/teacher/dashboard ----------
// The teacher's own home page: today's classes (and whether attendance is taken), marks still to enter,
// own attendance and salary, competitions to judge, notices and events. Only this teacher's data.
export async function teacherDashboard(req, res, next) {
  try {
    const staffId = req.user.staffId;
    if (!staffId) return res.status(403).json({ status: 'error', message: 'No staff profile is linked to this account' });
    const b = await basics();
    const sessionId = b.session ? b.session.session_id : null;

    const [prof, classes, exams, att, month, sal, judge, extra] = await Promise.all([
      pool.query('SELECT full_name, designation, status FROM staff WHERE staff_id = $1', [staffId]),
      pool.query(
        `SELECT t.timetable_id, t.period_number, t.start_time, t.end_time, d.darja_name, c.subject_title, r.room_name,
                cs.class_session_id, cs.status AS class_status,
                (SELECT COUNT(*)::int FROM student_attendance a WHERE a.class_session_id = cs.class_session_id) AS marked,
                (SELECT COUNT(*)::int FROM student_enrollment e JOIN student s ON s.student_id = e.student_id
                  WHERE e.status = 'Current' AND e.darja_id = t.darja_id AND e.session_id = t.session_id AND s.status = 'Active') AS students
           FROM timetable t
           JOIN darja d ON d.darja_id = t.darja_id
           JOIN course c ON c.course_id = t.course_id
           JOIN room r ON r.room_id = t.room_id
           LEFT JOIN class_session cs ON cs.timetable_id = t.timetable_id AND cs.session_date = ${TODAY}
          WHERE t.staff_id = $1 AND t.session_id = $2 AND t.is_active AND t.day_of_week = $3
          ORDER BY t.start_time, t.timetable_id`,
        [staffId, sessionId, b.dow]
      ),
      pool.query(
        `SELECT es.exam_id, es.course_id, x.exam_title, x.status AS exam_status, es.exam_date, d.darja_name, c.subject_title,
                (SELECT COUNT(*)::int FROM student_enrollment e JOIN student s ON s.student_id = e.student_id
                  WHERE e.status = 'Current' AND e.darja_id = x.darja_id AND e.session_id = x.session_id AND s.status = 'Active') AS students,
                (SELECT COUNT(*)::int FROM exam_result r WHERE r.exam_id = es.exam_id AND r.course_id = es.course_id) AS entered,
                (SELECT COUNT(*)::int FROM exam_result r WHERE r.exam_id = es.exam_id AND r.course_id = es.course_id AND r.result_status = 'Draft') AS draft,
                (SELECT COUNT(*)::int FROM exam_result r WHERE r.exam_id = es.exam_id AND r.course_id = es.course_id AND r.result_status = 'Submitted') AS submitted
           FROM exam_subject es
           JOIN examination x ON x.exam_id = es.exam_id
           JOIN darja d ON d.darja_id = x.darja_id
           JOIN course c ON c.course_id = es.course_id
          WHERE es.staff_id = $1 AND x.status IN ('Scheduled', 'Ongoing')
          ORDER BY es.exam_date, x.exam_id, c.subject_title`,
        [staffId]
      ),
      pool.query('SELECT status, check_in, check_out FROM staff_attendance WHERE staff_id = $1 AND attendance_date = ' + TODAY, [staffId]),
      pool.query(
        `SELECT COUNT(*) FILTER (WHERE status = 'Present')::int AS present, COUNT(*) FILTER (WHERE status = 'Late')::int AS late,
                COUNT(*) FILTER (WHERE status = 'Absent')::int AS absent, COUNT(*) FILTER (WHERE status = 'Leave')::int AS leave
           FROM staff_attendance
          WHERE staff_id = $1 AND attendance_date >= date_trunc('month', ${TODAY})::date AND attendance_date <= ${TODAY}`,
        [staffId]
      ),
      pool.query(
        `SELECT to_char(pay_month, 'YYYY-MM') AS month, net_payable, total_paid, remaining_balance, status
           FROM v_payroll_balance WHERE staff_id = $1 AND status <> 'Cancelled' ORDER BY pay_month DESC LIMIT 1`,
        [staffId]
      ),
      pool.query(
        `SELECT c.competition_id, c.title, c.competition_date, j.role,
                (SELECT COUNT(*)::int FROM competition_participation p
                  WHERE p.competition_id = c.competition_id AND p.status <> 'Withdrawn'
                    AND (SELECT COUNT(*) FROM competition_evaluation e WHERE e.judge_assignment_id = j.judge_assignment_id AND e.participation_id = p.participation_id)
                        < (SELECT COUNT(*) FROM competition_criteria k WHERE k.competition_id = c.competition_id)) AS remaining
           FROM competition_judge j JOIN competition c ON c.competition_id = j.competition_id
          WHERE j.staff_id = $1 AND c.status = 'Ongoing'
          ORDER BY c.competition_date, c.competition_id`,
        [staffId]
      ),
      noticesAndEvents('Teachers'),
    ]);

    const todayClasses = classes.rows.map((r) => ({
      timetableId: r.timetable_id, period: r.period_number, startTime: hhmm(r.start_time), endTime: hhmm(r.end_time),
      darja: r.darja_name, subject: r.subject_title, room: r.room_name,
      classSessionId: r.class_session_id, classStatus: r.class_status ?? 'Not created yet',
      students: r.students, attendanceMarked: r.marked,
      attendanceTaken: r.class_status === 'Held' && r.marked > 0,
    }));
    const marksToDo = exams.rows
      .map((r) => ({
        examId: r.exam_id, examTitle: r.exam_title, examStatus: r.exam_status, examDate: r.exam_date, darja: r.darja_name,
        subject: { id: r.course_id, title: r.subject_title },
        students: r.students, marksEntered: r.entered, draft: r.draft, submitted: r.submitted,
        notEntered: Math.max(r.students - r.entered, 0),
      }))
      .filter((r) => r.notEntered > 0 || r.draft > 0);
    const m = month.rows[0];
    const s = sal.rows[0];

    res.json({
      status: 'success',
      data: {
        today: b.today,
        dayName: DAY_NAMES[b.dow],
        session: b.session ? { id: b.session.session_id, name: b.session.session_name } : null,
        teacher: { fullName: prof.rows[0]?.full_name ?? null, designation: prof.rows[0]?.designation ?? null },
        todayClasses,
        classesNeedingAttendance: todayClasses.filter((c) => !c.attendanceTaken && c.classStatus !== 'Cancelled').length,
        marksToDo,
        myAttendanceToday: att.rows[0] ? { status: att.rows[0].status, checkIn: hhmm(att.rows[0].check_in), checkOut: hhmm(att.rows[0].check_out) } : { status: 'Not marked yet' },
        myAttendanceThisMonth: { present: m.present, late: m.late, absent: m.absent, leave: m.leave },
        latestSalary: s
          ? { month: s.month, netPayable: money(s.net_payable), paid: money(s.total_paid), remaining: money(s.remaining_balance), status: s.status }
          : null,
        competitionsToJudge: judge.rows.map((r) => ({ id: r.competition_id, title: r.title, date: r.competition_date, myRole: r.role, remainingForMe: r.remaining })),
        ...extra,
      },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/portal/student/dashboard ----------
// The student's own home page: today's classes and own attendance, attendance percent, fees, latest result,
// competitions, notices and events. Only this student's data.
export async function studentDashboard(req, res, next) {
  try {
    const studentId = req.user.studentId;
    if (!studentId) return res.status(403).json({ status: 'error', message: 'No student profile is linked to this account' });
    const b = await basics();

    const st = await pool.query('SELECT admission_no, full_name, status FROM student WHERE student_id = $1', [studentId]);
    const enr = await pool.query(
      `SELECT e.darja_id, d.darja_name, e.session_id, ses.session_name
         FROM student_enrollment e JOIN darja d ON d.darja_id = e.darja_id JOIN academic_session ses ON ses.session_id = e.session_id
        WHERE e.student_id = $1 AND e.status = 'Current'`,
      [studentId]
    );
    const e = enr.rows[0] ?? null;

    const [classes, att, fees, result, comps, extra] = await Promise.all([
      e
        ? pool.query(
            `SELECT t.period_number, t.start_time, t.end_time, c.subject_title, st.full_name AS teacher_name, r.room_name,
                    cs.status AS class_status, a.status AS my_status
               FROM timetable t
               JOIN course c ON c.course_id = t.course_id
               JOIN staff st ON st.staff_id = t.staff_id
               JOIN room r ON r.room_id = t.room_id
               LEFT JOIN class_session cs ON cs.timetable_id = t.timetable_id AND cs.session_date = ${TODAY}
               LEFT JOIN student_attendance a ON a.class_session_id = cs.class_session_id AND a.student_id = $3
              WHERE t.darja_id = $1 AND t.session_id = $2 AND t.is_active AND t.day_of_week = $4
              ORDER BY t.start_time, t.timetable_id`,
            [e.darja_id, e.session_id, studentId, b.dow]
          )
        : { rows: [] },
      e
        ? pool.query(
            `SELECT COUNT(*)::int AS total,
                    COUNT(*) FILTER (WHERE a.status = 'Present')::int AS present, COUNT(*) FILTER (WHERE a.status = 'Late')::int AS late,
                    COUNT(*) FILTER (WHERE a.status = 'Absent')::int AS absent, COUNT(*) FILTER (WHERE a.status = 'Leave')::int AS leave,
                    COUNT(*) FILTER (WHERE cs.session_date >= date_trunc('month', ${TODAY})::date)::int AS m_total,
                    COUNT(*) FILTER (WHERE cs.session_date >= date_trunc('month', ${TODAY})::date AND a.status IN ('Present','Late'))::int AS m_ok
               FROM student_attendance a
               JOIN class_session cs ON cs.class_session_id = a.class_session_id AND cs.status = 'Held'
               JOIN timetable t ON t.timetable_id = cs.timetable_id
              WHERE a.student_id = $1 AND t.session_id = $2`,
            [studentId, e.session_id]
          )
        : { rows: [{ total: 0, present: 0, late: 0, absent: 0, leave: 0, m_total: 0, m_ok: 0 }] },
      pool.query(
        `SELECT voucher_no, to_char(academic_month, 'YYYY-MM') AS month, due_date, outstanding, (due_date < ${TODAY}) AS overdue
           FROM v_fee_voucher_balance WHERE student_id = $1 AND status IN ('Pending','Partial') ORDER BY due_date, voucher_id`,
        [studentId]
      ),
      pool.query(
        `SELECT x.exam_id, x.exam_title, x.start_date, SUM(r.marks_obtained) AS obtained, SUM(r.total_marks) AS total, COUNT(*)::int AS subjects,
                (SELECT COUNT(*)::int FROM exam_subject e2 WHERE e2.exam_id = x.exam_id) AS subjects_in_exam,
                bool_and(r.marks_obtained >= es.passing_marks) AS all_passed
           FROM exam_result r
           JOIN examination x ON x.exam_id = r.exam_id
           JOIN exam_subject es ON es.exam_id = r.exam_id AND es.course_id = r.course_id
          WHERE r.student_id = $1 AND r.result_status = 'Published'
          GROUP BY x.exam_id, x.exam_title, x.start_date
          ORDER BY x.start_date DESC, x.exam_id DESC LIMIT 1`,
        [studentId]
      ),
      pool.query(
        `SELECT c.competition_id, c.title, c.competition_date, c.status, p.group_name
           FROM competition_participation p JOIN competition c ON c.competition_id = p.competition_id
          WHERE p.student_id = $1 AND p.status <> 'Withdrawn' AND c.status IN ('Upcoming', 'Ongoing')
          ORDER BY c.competition_date, c.competition_id LIMIT 5`,
        [studentId]
      ),
      noticesAndEvents('Students'),
    ]);

    const a = att.rows[0];
    const open = fees.rows;
    const next = open[0];
    const r = result.rows[0];

    res.json({
      status: 'success',
      data: {
        today: b.today,
        dayName: DAY_NAMES[b.dow],
        student: { admissionNo: st.rows[0]?.admission_no ?? null, fullName: st.rows[0]?.full_name ?? null, status: st.rows[0]?.status ?? null },
        enrollment: e ? { darja: { id: e.darja_id, name: e.darja_name }, session: { id: e.session_id, name: e.session_name } } : null,
        todayClasses: classes.rows.map((c) => ({
          period: c.period_number, startTime: hhmm(c.start_time), endTime: hhmm(c.end_time), subject: c.subject_title,
          teacher: c.teacher_name, room: c.room_name, classStatus: c.class_status ?? 'Not created yet', myAttendance: c.my_status ?? null,
        })),
        attendance: {
          totalClasses: a.total, present: a.present, late: a.late, absent: a.absent, leave: a.leave,
          percent: pct(a.present + a.late, a.total), thisMonthPercent: pct(a.m_ok, a.m_total),
        },
        fees: {
          totalOutstanding: money(open.reduce((s, v) => s + Number(v.outstanding), 0)),
          unpaidVouchers: open.length,
          overdueVouchers: open.filter((v) => v.overdue).length,
          nextDue: next ? { voucherNo: next.voucher_no, month: next.month, dueDate: next.due_date, outstanding: money(next.outstanding), overdue: next.overdue } : null,
        },
        latestResult: r
          ? {
              examId: r.exam_id, title: r.exam_title, startDate: r.start_date, subjects: r.subjects, subjectsInExam: r.subjects_in_exam,
              complete: r.subjects === r.subjects_in_exam, obtained: money(r.obtained), total: money(r.total),
              percentage: pct(Number(r.obtained), Number(r.total)), allSubjectsPassed: r.all_passed,
            }
          : null,
        myCompetitions: comps.rows.map((c) => ({ id: c.competition_id, title: c.title, date: c.competition_date, status: c.status, groupName: c.group_name })),
        ...extra,
      },
    });
  } catch (err) {
    next(err);
  }
}