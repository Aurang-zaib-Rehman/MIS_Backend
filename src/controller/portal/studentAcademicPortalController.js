import pool from '../../config/db.js';
import { parseId, isValidDate, getPagination } from '../../utils/helper.js';
import { formatHHMM } from '../../utils/formatters.js';
import {
  SLOT_SQL,
  pickSession,
  sendError,
  slotFormat,
  attendancePct,
  currentEnrollment,
  noStudent,
  noEnrollment,
} from './portalHelpers.js';

// ---------- GET /api/portal/student/profile ----------
export async function studentProfile(req, res, next) {
  try {
    if (!req.user.studentId) return noStudent(res);
    const { rows } = await pool.query(
      `SELECT s.student_id, s.admission_no, s.full_name, s.date_of_birth, s.admission_date, s.current_address,
              s.permanent_address, s.cnic_form_b, s.contact_number, s.emergency_contact, s.status,
              COALESCE(u.profile_picture, s.profile_picture) AS profile_picture,
              dep.department_name, g.full_name AS guardian_name, g.relationship, g.contact_number AS guardian_contact,
              g.occupation AS guardian_occupation, g.address AS guardian_address
         FROM student s
         JOIN department dep ON dep.department_id = s.department_id
         JOIN guardian g ON g.guardian_id = s.guardian_id
         LEFT JOIN user_account u ON u.student_id = s.student_id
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
        profilePicture: s.profile_picture || null,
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
        total: o.total + r.total, present: o.present + r.present,
        late: o.late + r.late, absent: o.absent + r.absent, leave: o.leave + r.on_leave,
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
          totalClasses: all.total, present: all.present, late: all.late,
          absent: all.absent, leave: all.leave, percentage: attendancePct(all.present, all.late, all.total),
        },
        bySubject: sum.rows.map((r) => ({
          subject: { id: r.course_id, title: r.subject_title },
          totalClasses: r.total, present: r.present, late: r.late,
          absent: r.absent, leave: r.on_leave, percentage: attendancePct(r.present, r.late, r.total),
        })),
        history: hist.rows.map((r) => ({
          classId: r.class_session_id, date: r.session_date,
          startTime: formatHHMM(r.start_time), endTime: formatHHMM(r.end_time),
          subject: { id: r.course_id, title: r.subject_title },
          status: r.status, changedBySystem: r.is_auto_converted,
          originalStatus: r.original_status, reason: r.conversion_reason,
        })),
        pagination: { page, limit, total: all.total, totalPages: Math.ceil(all.total / limit) },
      },
    });
  } catch (err) {
    next(err);
  }
}
