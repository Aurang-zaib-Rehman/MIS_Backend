export const EXAM_TYPES = ['Term', 'Annual'];
export const STATUS_ORDER = ['Scheduled', 'Ongoing', 'Completed'];

export const SELECT_EXAM = `
  SELECT x.exam_id, x.exam_title, x.exam_type, x.start_date, x.end_date, x.status,
         x.session_id, ses.session_name, x.darja_id, d.darja_name,
         (SELECT COUNT(*)::int FROM exam_subject es WHERE es.exam_id = x.exam_id) AS subject_count
    FROM examination x
    JOIN academic_session ses ON ses.session_id = x.session_id
    JOIN darja d ON d.darja_id = x.darja_id`;

export const formatExam = (r) => ({
  id: r.exam_id,
  title: r.exam_title,
  type: r.exam_type,
  startDate: r.start_date,
  endDate: r.end_date,
  status: r.status,
  session: { id: r.session_id, name: r.session_name },
  darja: { id: r.darja_id, name: r.darja_name },
  subjectCount: r.subject_count,
});

export const SELECT_SUBJECTS = `
  SELECT es.exam_subject_id, es.course_id, c.subject_title, es.staff_id, st.full_name AS teacher_name,
         es.exam_date, es.total_marks, es.passing_marks,
         (SELECT COUNT(*)::int FROM exam_result r WHERE r.exam_id = es.exam_id AND r.course_id = es.course_id) AS result_count
    FROM exam_subject es
    JOIN course c ON c.course_id = es.course_id
    JOIN staff st ON st.staff_id = es.staff_id`;

export const formatSubject = (r) => ({
  id: r.exam_subject_id,
  subject: { id: r.course_id, title: r.subject_title },
  teacher: { id: r.staff_id, fullName: r.teacher_name },
  examDate: r.exam_date,
  totalMarks: Number(r.total_marks),
  passingMarks: Number(r.passing_marks),
  resultCount: r.result_count,
});

export async function fetchExam(db, id) {
  const { rows } = await db.query(`${SELECT_EXAM} WHERE x.exam_id = $1`, [id]);
  return rows[0] ? formatExam(rows[0]) : null;
}

export async function fetchSubjects(db, examId) {
  const { rows } = await db.query(`${SELECT_SUBJECTS} WHERE es.exam_id = $1 ORDER BY c.subject_title`, [examId]);
  return rows.map(formatSubject);
}

// marks: a number from min to 9999.99 with at most 2 decimals
export function isExamMarks(n, min, strictlyAbove = false) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n > 9999.99) return false;
  if (strictlyAbove ? n <= min : n < min) return false;
  return Math.abs(Math.round(n * 100) - n * 100) < 1e-6;
}
