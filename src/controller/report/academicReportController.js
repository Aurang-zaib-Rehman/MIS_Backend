import pool from '../../config/db.js';
import { parseId } from '../../utils/helper.js';
import { roundMoney as money, calcPercent as pct } from '../../utils/formatters.js';
import { bad, getFormat, sendReport, getRange, optId } from '../../utils/reportExport.js';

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
