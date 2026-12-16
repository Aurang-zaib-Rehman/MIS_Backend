import pool from '../../config/db.js';
import { parseId } from '../../utils/helper.js';
import { TODAY_PK_SQL as TODAY } from '../../utils/sqlConstants.js';
import { roundMoney, calcPercent } from '../../utils/formatters.js';
import { noStudent } from './portalHelpers.js';

// ---------- GET /api/portal/student/results?examId=&sessionId= ----------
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
        totalObtained: roundMoney(obtained),
        totalMarks: total,
        percentage: calcPercent(obtained, total),
        result: complete ? (e.subjects.every((x) => x.passed) ? 'Pass' : 'Fail') : 'Pending',
      };
    });
    res.json({ status: 'success', data });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/portal/student/fees ----------
export async function studentFees(req, res, next) {
  try {
    if (!req.user.studentId) return noStudent(res);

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
    res.json({
      status: 'success',
      data: {
        totals: {
          totalOutstanding: roundMoney(open.reduce((s, r) => s + Number(r.outstanding), 0)),
          overdueAmount: roundMoney(open.filter((r) => r.overdue).reduce((s, r) => s + Number(r.outstanding), 0)),
          totalPaid: roundMoney(p.rows.reduce((s, r) => s + Number(r.amount_paid), 0)),
        },
        vouchers: v.rows.map((r) => ({
          id: r.voucher_id, voucherNo: r.voucher_no, month: r.academic_month,
          monthlyFee: Number(r.monthly_fee_amount), discount: Number(r.discount_amount),
          netPayable: Number(r.net_payable), paid: Number(r.total_paid),
          outstanding: Number(r.outstanding), dueDate: r.due_date, status: r.status, overdue: r.overdue,
        })),
        payments: p.rows.map((r) => ({
          id: r.payment_id, receiptNo: r.receipt_no, amount: Number(r.amount_paid),
          date: r.payment_date, method: r.payment_method, referenceNo: r.reference_no,
          voucherNo: r.voucher_no, month: r.academic_month,
        })),
      },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/portal/student/competitions ----------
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
          competitionId: r.competition_id, title: r.title, date: r.competition_date,
          levelCategory: r.level_category, maxMarks: Number(r.max_marks),
          scoringPolicy: r.scoring_policy, competitionStatus: r.competition_status,
          myStatus: r.my_status, groupName: r.group_name, participants: r.participants,
          finalScore: out && r.final_score !== null ? Number(r.final_score) : null,
          position: out ? r.position_secured : null,
        };
      }),
    });
  } catch (err) {
    next(err);
  }
}
