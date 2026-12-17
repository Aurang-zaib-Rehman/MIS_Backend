import bcrypt from 'bcryptjs';
import pool from '../../config/db.js';
import { writeAudit } from '../../audit/audit.js';
import { safeRollback } from '../../utils/dbTransaction.js';
import {
  isPositiveIntId,
  isValidUsername,
  isValidEmail,
  isStrongPassword,
  buildUniqueUsername,
  generateTempPassword,
} from '../../utils/helper.js';
import {
  fetchStudent,
  validateStudent,
  validateGuardian,
  validateDocumentInput,
} from './studentHelpers.js';

// ---------- POST /api/students ----------
export async function createStudent(req, res, next) {
  const body = req.body || {};
  const s = validateStudent(body.student || {}, false);
  const g = validateGuardian(body.guardian);
  const errors = [...s.errors, ...g.errors];

  const createAccount = body.createAccount === undefined ? true : body.createAccount;
  if (typeof createAccount !== 'boolean') errors.push('createAccount must be true or false');
  if (createAccount) {
    if (!isValidEmail(body.email)) {
      errors.push('A valid email is required when creating a login account');
    }
    if (body.password !== undefined && body.password !== null && body.password !== '') {
      if (!isStrongPassword(body.password)) {
        errors.push('password must be 8 to 128 characters and include uppercase, lowercase, and a number');
      }
    }
  }
  if (body.username !== undefined && body.username !== null && !isValidUsername(body.username)) {
    errors.push('username must be 3 to 50 characters: letters, numbers, dot, dash or underscore');
  }

  const rawDarjaId = body.darjaId !== undefined ? body.darjaId : body.student?.darjaId;
  let requestedDarjaId = null;
  if (rawDarjaId === undefined || rawDarjaId === null || rawDarjaId === '') {
    errors.push('Department and Darja are required for student admission.');
  } else if (!isPositiveIntId(rawDarjaId)) {
    errors.push('darjaId must be a whole number');
  } else {
    requestedDarjaId = rawDarjaId;
  }

  let requestedSessionId = null;
  if (body.sessionId !== undefined && body.sessionId !== null && body.sessionId !== '') {
    if (!isPositiveIntId(body.sessionId)) errors.push('sessionId must be a whole number');
    else requestedSessionId = body.sessionId;
  }

  let validatedCertificate = null;
  if (body.previousCertificate !== undefined && body.previousCertificate !== null) {
    const docCheck = validateDocumentInput(body.previousCertificate, 'Previous Certificate');
    if (docCheck.error) errors.push(docCheck.error);
    else validatedCertificate = docCheck;
  }

  if (errors.length) {
    return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
  }
  const sv = s.v;
  const gv = g.v;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Required Darja + Active Session validation before inserting rows
    let resolvedSessionId = requestedSessionId;
    const dj = await client.query('SELECT darja_id, department_id FROM darja WHERE darja_id = $1', [requestedDarjaId]);
    if (!dj.rows[0]) {
      await safeRollback(client);
      return res.status(400).json({ status: 'error', message: 'Selected Darja does not exist.' });
    }
    if (dj.rows[0].department_id !== sv.department_id) {
      await safeRollback(client);
      return res.status(400).json({ status: 'error', message: 'Selected Darja does not belong to the chosen Department.' });
    }
    if (!resolvedSessionId) {
      const act = await client.query("SELECT session_id FROM academic_session WHERE status = 'Active' LIMIT 1");
      if (!act.rows[0]) {
        await safeRollback(client);
        return res.status(400).json({ status: 'error', message: 'An active academic session is required before admitting students.' });
      }
      resolvedSessionId = act.rows[0].session_id;
    } else {
      const ses = await client.query('SELECT session_id FROM academic_session WHERE session_id = $1', [resolvedSessionId]);
      if (!ses.rows[0]) {
        await safeRollback(client);
        return res.status(400).json({ status: 'error', message: 'Selected academic session does not exist.' });
      }
    }

    // 1) Guardian: reuse if this CNIC already exists; fill/update occupation & address if provided
    const ins = await client.query(
      `INSERT INTO guardian (guardian_cnic, full_name, relationship, contact_number, occupation, address)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (guardian_cnic) DO UPDATE
          SET occupation = COALESCE(NULLIF(EXCLUDED.occupation, ''), guardian.occupation),
              address    = COALESCE(NULLIF(EXCLUDED.address, ''), guardian.address)
       RETURNING guardian_id, (xmax <> 0) AS reused`,
      [gv.guardian_cnic, gv.full_name, gv.relationship, gv.contact_number, gv.occupation ?? null, gv.address ?? null]
    );
    const guardianReused = Boolean(ins.rows[0].reused);
    const guardianId = ins.rows[0].guardian_id;

    // 2) Student
    const st = await client.query(
      `INSERT INTO student
         (admission_no, full_name, date_of_birth, admission_date, current_address, permanent_address,
          monthly_fee, cnic_form_b, contact_number, emergency_contact, guardian_id, department_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING student_id`,
      [
        sv.admission_no, sv.full_name, sv.date_of_birth, sv.admission_date, sv.current_address,
        sv.permanent_address ?? null, sv.monthly_fee ?? 0, sv.cnic_form_b ?? null,
        sv.contact_number ?? null, sv.emergency_contact ?? null, guardianId, sv.department_id,
      ]
    );
    const studentId = st.rows[0].student_id;

    // 2b) Mandatory Initial Darja Enrollment
    await client.query(
      `INSERT INTO student_enrollment (student_id, darja_id, session_id, enrollment_date, status)
       VALUES ($1, $2, $3, $4, 'Current')`,
      [studentId, requestedDarjaId, resolvedSessionId, sv.admission_date]
    );

    // 2c) Optional Previous Certificate document
    if (validatedCertificate) {
      await client.query(
        `INSERT INTO student_document (student_id, document_type, file_path, uploaded_by)
         VALUES ($1, $2, $3, $4)`,
        [studentId, validatedCertificate.documentType, validatedCertificate.filePath, req.user.id]
      );
    }

    // 3) Login account
    let account = null;
    if (createAccount) {
      const cleanEmail = body.email.trim().toLowerCase();
      const generated = !body.password;
      const plainPassword = generated ? generateTempPassword() : body.password;
      const hash = await bcrypt.hash(plainPassword, 12);
      const username = body.username
        ? body.username.trim()
        : await buildUniqueUsername(client, sv.full_name, cleanEmail);
      const acc = await client.query(
        `INSERT INTO user_account (username, email, password_hash, role, student_id, must_change_password, created_by)
         VALUES ($1, $2, $3, 'student', $4, true, $5)
         RETURNING user_id, username, email, role, must_change_password`,
        [username, cleanEmail, hash, studentId, req.user.id]
      );
      account = {
        userId: acc.rows[0].user_id,
        username: acc.rows[0].username,
        email: acc.rows[0].email,
        role: acc.rows[0].role,
        mustChangePassword: acc.rows[0].must_change_password,
        tempPassword: plainPassword,
      };
    }

    const student = await fetchStudent(client, studentId);
    const courseRows = await client.query(
      `SELECT course_id, subject_title, credit_hours
         FROM course
        WHERE darja_id = $1 AND status = 'Active'
        ORDER BY subject_title`,
      [requestedDarjaId]
    );
    const assignedCourses = courseRows.rows.map((c) => ({
      id: c.course_id,
      title: c.subject_title,
      creditHours: c.credit_hours === null ? null : Number(c.credit_hours),
    }));
    await client.query('COMMIT');

    await writeAudit({
      action: 'CREATE_STUDENT',
      entityType: 'student',
      entityId: studentId,
      performedBy: req.user.id,
      newValue: { admissionNo: sv.admission_no, fullName: sv.full_name, guardianReused, accountCreated: !!account },
      ip: req.ip,
    });
    if (account) {
      await writeAudit({
        action: 'CREATE_ACCOUNT',
        entityType: 'user_account',
        entityId: account.userId,
        performedBy: req.user.id,
        newValue: { username: account.username, email: account.email, role: 'student', studentId },
        ip: req.ip,
      });
    }

    res.status(201).json({
      status: 'success',
      message: account
        ? account.tempPassword
          ? 'Student and login account created. Give the temporary password to the student.'
          : 'Student and login account created.'
        : 'Student created (no login account).',
      data: { student, guardianReused, account, assignedCourses },
    });
  } catch (err) {
    await safeRollback(client);
    if (err.code === '23503') {
      return res.status(404).json({ status: 'error', message: 'Department not found' });
    }
    next(err);
  } finally {
    client.release();
  }
}
