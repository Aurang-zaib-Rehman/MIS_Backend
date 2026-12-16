export const MAX_RECORDS = 500;

// Grade rule (change it here if your madrassa uses another scale):
// below passing marks = F, otherwise by percentage: 90+ A+, 80+ A, 70+ B, 60+ C, else D
export function gradeFor(marks, total, passing) {
  if (marks < passing) return 'F';
  const p = (marks / total) * 100;
  if (p >= 90) return 'A+';
  if (p >= 80) return 'A';
  if (p >= 70) return 'B';
  if (p >= 60) return 'C';
  return 'D';
}

export function isPaperMarks(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > 9999.99) return false;
  return Math.abs(Math.round(n * 100) - n * 100) < 1e-6;
}

// Loads the exam subject. For a teacher, it must be his own.
export async function loadExamSubject(db, examId, courseId, lock = false) {
  const { rows } = await db.query(
    `SELECT es.exam_subject_id, es.exam_id, es.course_id, es.staff_id, es.exam_date, es.total_marks, es.passing_marks,
            x.exam_title, x.status AS exam_status, x.darja_id, x.session_id, d.darja_name, c.subject_title
       FROM exam_subject es
       JOIN examination x ON x.exam_id = es.exam_id
       JOIN darja d ON d.darja_id = x.darja_id
       JOIN course c ON c.course_id = es.course_id
      WHERE es.exam_id = $1 AND es.course_id = $2 ${lock ? 'FOR UPDATE OF es' : ''}`,
    [examId, courseId]
  );
  return rows[0] || null;
}

// Students of this paper: current students of the darja + anyone who already has a mark
export const SHEET_SQL = `
  WITH ids AS (
    SELECT e.student_id
      FROM student_enrollment e JOIN student s ON s.student_id = e.student_id
     WHERE e.status = 'Current' AND e.darja_id = $3 AND e.session_id = $4 AND s.status = 'Active'
    UNION
    SELECT student_id FROM exam_result WHERE exam_id = $1 AND course_id = $2
  )
  SELECT s.student_id, s.admission_no, s.full_name,
         r.marks_obtained, r.grade, r.result_status
    FROM ids
    JOIN student s ON s.student_id = ids.student_id
    LEFT JOIN exam_result r ON r.student_id = s.student_id AND r.exam_id = $1 AND r.course_id = $2
   ORDER BY s.admission_no`;

export const formatPaper = (p) => ({
  examId: p.exam_id,
  examTitle: p.exam_title,
  examStatus: p.exam_status,
  darja: { id: p.darja_id, name: p.darja_name },
  subject: { id: p.course_id, title: p.subject_title },
  examDate: p.exam_date,
  totalMarks: Number(p.total_marks),
  passingMarks: Number(p.passing_marks),
});

export function mineOr403(req, res, p) {
  if (!p) {
    res.status(404).json({ status: 'error', message: 'This subject is not in this exam' });
    return false;
  }
  if (p.staff_id !== req.user.staffId) {
    res.status(403).json({ status: 'error', message: 'This exam subject is not assigned to you' });
    return false;
  }
  return true;
}
