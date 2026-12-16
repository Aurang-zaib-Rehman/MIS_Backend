import bcrypt from 'bcryptjs';
import pool from '../config/db.js';
import { writeAudit } from '../audit/audit.js';
import {
  parseId,
  normalizeCnic,
  isValidPhone,
  isValidDate,
  isValidUsername,
  isValidEmail,
  isStrongPassword,
  deriveUsernameFromEmail,
  resolveUniqueUsername,
  generateTempPassword,
  getPagination,
} from '../utils/helper.js';

const STUDENT_STATUSES = ['Active', 'Suspended', 'Graduated', 'Withdrawn', 'Discontinued'];
const MAX_DOCUMENT_DATA_LENGTH = 2200000; // ~1.5 MB binary encoded as base64 data URL
const DOCUMENT_DATA_RE = /^data:(image\/(jpeg|jpg|png|webp)|application\/pdf);base64,[A-Za-z0-9+/=]+$/;

function validateDocumentInput(doc, defaultType = 'Previous Certificate') {
  if (!doc || typeof doc !== 'object') {
    return { error: 'Document payload must be an object with fileDataUrl' };
  }
  const rawType = doc.documentType === undefined || doc.documentType === null || doc.documentType === ''
    ? defaultType
    : doc.documentType;
  if (typeof rawType !== 'string' || rawType.trim().length < 1 || rawType.trim().length > 50) {
    return { error: 'documentType must be 1 to 50 characters' };
  }
  const dataUrl = typeof doc.fileDataUrl === 'string' ? doc.fileDataUrl.trim() : '';
  if (!dataUrl) {
    return { error: 'fileDataUrl is required' };
  }
  if (dataUrl.length > MAX_DOCUMENT_DATA_LENGTH) {
    return { error: 'Document file is too large (maximum 1.5 MB)' };
  }
  if (!DOCUMENT_DATA_RE.test(dataUrl)) {
    return { error: 'Document must be a valid PDF, JPG, PNG, or WebP file' };
  }
  return { documentType: rawType.trim(), filePath: dataUrl };
}

const formatDocument = (r) => ({
  id: r.document_id,
  studentId: r.student_id,
  documentType: r.document_type,
  fileDataUrl: r.file_path,
  uploadedBy: r.uploaded_by,
  uploadedAt: r.uploaded_at,
});

// ---------- one query that gives the full student picture ----------
const SELECT_STUDENT = `
  SELECT s.student_id, s.admission_no, s.full_name, s.date_of_birth, s.admission_date,
         s.current_address, s.permanent_address, s.monthly_fee, s.cnic_form_b,
         s.contact_number, s.emergency_contact, s.status, s.profile_picture,
         s.department_id, dep.department_name,
         g.guardian_id, g.guardian_cnic, g.full_name AS guardian_name,
         g.relationship, g.contact_number AS guardian_contact,
         g.occupation AS guardian_occupation, g.address AS guardian_address,
         ce.enrollment_id AS current_enrollment_id, ce.darja_id AS current_darja_id,
         cd.darja_name AS current_darja_name, ce.session_id AS current_session_id,
         cs.session_name AS current_session_name, ce.enrollment_date AS current_enrollment_date,
         u.user_id, u.username, u.email, u.is_active AS account_active,
         u.must_change_password, u.last_login_at
    FROM student s
    JOIN department dep ON dep.department_id = s.department_id
    JOIN guardian g     ON g.guardian_id = s.guardian_id
    LEFT JOIN student_enrollment ce ON ce.student_id = s.student_id AND ce.status = 'Current'
    LEFT JOIN darja cd              ON cd.darja_id = ce.darja_id
    LEFT JOIN academic_session cs   ON cs.session_id = ce.session_id
    LEFT JOIN user_account u ON u.student_id = s.student_id`;

function format(r) {
  return {
    id: r.student_id,
    admissionNo: r.admission_no,
    fullName: r.full_name,
    dateOfBirth: r.date_of_birth,
    admissionDate: r.admission_date,
    currentAddress: r.current_address,
    permanentAddress: r.permanent_address,
    monthlyFee: Number(r.monthly_fee),
    cnicFormB: r.cnic_form_b,
    contactNumber: r.contact_number,
    emergencyContact: r.emergency_contact,
    status: r.status,
    profilePicture: r.profile_picture,
    department: { id: r.department_id, name: r.department_name },
    currentEnrollment: r.current_enrollment_id
      ? {
          id: r.current_enrollment_id,
          darjaId: r.current_darja_id,
          darjaName: r.current_darja_name,
          sessionId: r.current_session_id,
          sessionName: r.current_session_name,
          enrollmentDate: r.current_enrollment_date,
        }
      : null,
    guardian: {
      id: r.guardian_id,
      cnic: r.guardian_cnic,
      fullName: r.guardian_name,
      relationship: r.relationship,
      contactNumber: r.guardian_contact,
      occupation: r.guardian_occupation ?? null,
      address: r.guardian_address ?? null,
    },
    account: r.user_id
      ? {
          userId: r.user_id,
          username: r.username,
          email: r.email,
          isActive: r.account_active,
          mustChangePassword: r.must_change_password,
          lastLoginAt: r.last_login_at,
        }
      : null,
  };
}

async function fetchStudent(db, id) {
  const { rows } = await db.query(`${SELECT_STUDENT} WHERE s.student_id = $1`, [id]);
  return rows[0] ? format(rows[0]) : null;
}

// ---------- validation ----------
function optionalText(body, key, col, max, errors, v) {
  if (body[key] === undefined) return;
  if (body[key] === null || body[key] === '') {
    v[col] = null;
  } else if (typeof body[key] !== 'string' || body[key].trim().length > max) {
    errors.push(`${key} must be text up to ${max} characters`);
  } else {
    v[col] = body[key].trim();
  }
}

function validateStudent(body, partial) {
  const errors = [];
  const v = {};
  const has = (k) => body[k] !== undefined;

  if (!partial) {
    for (const k of ['admissionNo', 'fullName', 'dateOfBirth', 'admissionDate', 'currentAddress', 'departmentId']) {
      if (!has(k)) errors.push(`student.${k} is required`);
    }
  }

  if (has('admissionNo')) {
    if (typeof body.admissionNo !== 'string' || !/^[A-Za-z0-9._-]{3,30}$/.test(body.admissionNo.trim())) {
      errors.push('admissionNo must be 3 to 30 characters: letters, numbers, dot, dash or underscore');
    } else {
      v.admission_no = body.admissionNo.trim();
    }
  }
  if (has('fullName')) {
    const s = typeof body.fullName === 'string' ? body.fullName.trim() : '';
    if (s.length < 2 || s.length > 150) errors.push('fullName must be 2 to 150 characters');
    else v.full_name = s;
  }
  if (has('dateOfBirth')) {
    if (!isValidDate(body.dateOfBirth)) errors.push('dateOfBirth must be a real date like 2012-05-20');
    else v.date_of_birth = body.dateOfBirth;
  }
  if (has('admissionDate')) {
    if (!isValidDate(body.admissionDate)) errors.push('admissionDate must be a real date like 2026-04-01');
    else v.admission_date = body.admissionDate;
  }
  if (has('currentAddress')) {
    const s = typeof body.currentAddress === 'string' ? body.currentAddress.trim() : '';
    if (s.length < 1 || s.length > 500) errors.push('currentAddress must be 1 to 500 characters');
    else v.current_address = s;
  }
  optionalText(body, 'permanentAddress', 'permanent_address', 500, errors, v);

  if (has('monthlyFee')) {
    const n = Number(body.monthlyFee);
    if (body.monthlyFee === null || body.monthlyFee === '' || !Number.isFinite(n) || n < 0 || n > 99999999.99) {
      errors.push('monthlyFee must be a number, 0 or more');
    } else {
      v.monthly_fee = n;
    }
  }
  if (has('cnicFormB')) {
    if (body.cnicFormB === null || body.cnicFormB === '') {
      v.cnic_form_b = null;
    } else {
      const c = normalizeCnic(body.cnicFormB);
      if (!c) errors.push('cnicFormB must be 13 digits, like 17301-1234567-1');
      else v.cnic_form_b = c;
    }
  }
  for (const [key, col] of [['contactNumber', 'contact_number'], ['emergencyContact', 'emergency_contact']]) {
    if (has(key)) {
      if (body[key] === null || body[key] === '') v[col] = null;
      else if (!isValidPhone(body[key])) errors.push(`${key} is not a valid phone number`);
      else v[col] = body[key].trim();
    }
  }
  if (has('departmentId')) {
    if (!Number.isInteger(body.departmentId) || body.departmentId < 1) errors.push('departmentId must be a whole number');
    else v.department_id = body.departmentId;
  }

  if (errors.length === 0 && v.date_of_birth && v.admission_date && v.admission_date < v.date_of_birth) {
    errors.push('admissionDate cannot be before dateOfBirth');
  }
  return { errors, v };
}

function validateGuardian(g) {
  const errors = [];
  const v = {};
  if (!g || typeof g !== 'object') return { errors: ['guardian is required'], v };

  const cnic = normalizeCnic(g.guardianCnic);
  if (!cnic) errors.push('guardian.guardianCnic must be 13 digits, like 17301-1234567-1');
  else v.guardian_cnic = cnic;

  const name = typeof g.fullName === 'string' ? g.fullName.trim() : '';
  if (name.length < 2 || name.length > 150) errors.push('guardian.fullName must be 2 to 150 characters');
  else v.full_name = name;

  const rel = typeof g.relationship === 'string' ? g.relationship.trim() : '';
  if (rel.length < 1 || rel.length > 50) errors.push('guardian.relationship must be 1 to 50 characters (Father, Uncle...)');
  else v.relationship = rel;

  if (!isValidPhone(g.contactNumber)) errors.push('guardian.contactNumber is not a valid phone number');
  else v.contact_number = g.contactNumber.trim();

  optionalText(g, 'occupation', 'occupation', 100, errors, v);
  optionalText(g, 'address', 'address', 500, errors, v);
  return { errors, v };
}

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

  let requestedDarjaId = null;
  if (body.darjaId !== undefined && body.darjaId !== null && body.darjaId !== '') {
    if (!Number.isInteger(body.darjaId) || body.darjaId < 1 || body.darjaId > 2147483647) {
      errors.push('darjaId must be a whole number');
    } else {
      requestedDarjaId = body.darjaId;
    }
  }

  let requestedSessionId = null;
  if (body.sessionId !== undefined && body.sessionId !== null && body.sessionId !== '') {
    if (!Number.isInteger(body.sessionId) || body.sessionId < 1 || body.sessionId > 2147483647) {
      errors.push('sessionId must be a whole number');
    } else {
      requestedSessionId = body.sessionId;
    }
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

    // Optional Darja + Session validation before inserting rows
    let resolvedSessionId = requestedSessionId;
    if (requestedDarjaId) {
      const dj = await client.query('SELECT darja_id, department_id FROM darja WHERE darja_id = $1', [requestedDarjaId]);
      if (!dj.rows[0]) {
        await client.query('ROLLBACK');
        return res.status(400).json({ status: 'error', message: 'Selected darja does not exist' });
      }
      if (dj.rows[0].department_id !== sv.department_id) {
        await client.query('ROLLBACK');
        return res.status(400).json({ status: 'error', message: 'Selected darja does not belong to the selected department' });
      }
      if (!resolvedSessionId) {
        const act = await client.query("SELECT session_id FROM academic_session WHERE status = 'Active' LIMIT 1");
        if (!act.rows[0]) {
          await client.query('ROLLBACK');
          return res.status(400).json({ status: 'error', message: 'No active academic session found. Activate a session first.' });
        }
        resolvedSessionId = act.rows[0].session_id;
      } else {
        const ses = await client.query('SELECT session_id FROM academic_session WHERE session_id = $1', [resolvedSessionId]);
        if (!ses.rows[0]) {
          await client.query('ROLLBACK');
          return res.status(400).json({ status: 'error', message: 'Selected academic session does not exist' });
        }
      }
    }

    // 1) Guardian: reuse if this CNIC already exists (brothers share one guardian)
    //    If new occupation/address is provided for an existing guardian, fill/update it cleanly.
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

    // 2b) Initial Darja Enrollment (when darjaId provided during admission)
    if (requestedDarjaId && resolvedSessionId) {
      await client.query(
        `INSERT INTO student_enrollment (student_id, darja_id, session_id, enrollment_date, status)
         VALUES ($1, $2, $3, $4, 'Current')`,
        [studentId, requestedDarjaId, resolvedSessionId, sv.admission_date]
      );
    }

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
      const baseUsername = sv.admission_no
        ? sv.admission_no.toLowerCase()
        : deriveUsernameFromEmail(cleanEmail, `student${studentId}`);
      const username = body.username
        ? body.username.trim()
        : await resolveUniqueUsername(client, baseUsername);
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
        tempPassword: plainPassword, // shown ONLY this one time
      };
    }

    const student = await fetchStudent(client, studentId);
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
      data: { student, guardianReused, account },
    });
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore */
    }
    if (err.code === '23503') {
      return res.status(404).json({ status: 'error', message: 'Department not found' });
    }
    next(err);
  } finally {
    client.release();
  }
}

// ---------- GET /api/students?q=&status=&departmentId=&page=&limit= ----------
export async function listStudents(req, res, next) {
  try {
    const { page, limit, offset } = getPagination(req.query);

    const q = typeof req.query.q === 'string' && req.query.q.trim() ? req.query.q.trim() : null;
    const search = q ? `%${q.replace(/[\\%_]/g, '\\$&')}%` : null;

    let status = null;
    if (req.query.status !== undefined) {
      if (!STUDENT_STATUSES.includes(req.query.status)) {
        return res
          .status(400)
          .json({ status: 'error', message: `status must be one of: ${STUDENT_STATUSES.join(', ')}` });
      }
      status = req.query.status;
    }
    let departmentId = null;
    if (req.query.departmentId !== undefined) {
      departmentId = parseId(req.query.departmentId);
      if (!departmentId) return res.status(400).json({ status: 'error', message: 'Invalid departmentId' });
    }

    const where = `
      WHERE ($1::text IS NULL OR s.full_name ILIKE $1 OR s.admission_no ILIKE $1
             OR s.cnic_form_b ILIKE $1 OR s.contact_number ILIKE $1 OR g.full_name ILIKE $1)
        AND ($2::text IS NULL OR s.status = $2)
        AND ($3::int IS NULL OR s.department_id = $3)`;

    const total = await pool.query(
      `SELECT COUNT(*)::int AS n FROM student s JOIN guardian g ON g.guardian_id = s.guardian_id ${where}`,
      [search, status, departmentId]
    );
    const { rows } = await pool.query(
      `${SELECT_STUDENT} ${where} ORDER BY s.full_name, s.student_id LIMIT $4 OFFSET $5`,
      [search, status, departmentId, limit, offset]
    );

    res.json({
      status: 'success',
      data: rows.map(format),
      pagination: { page, limit, total: total.rows[0].n, totalPages: Math.ceil(total.rows[0].n / limit) },
    });
  } catch (err) {
    next(err);
  }
}

// ---------- GET /api/students/:id ----------
export async function getStudent(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid student id' });

    const student = await fetchStudent(pool, id);
    if (!student) return res.status(404).json({ status: 'error', message: 'Student not found' });
    res.json({ status: 'success', data: student });
  } catch (err) {
    next(err);
  }
}

// ---------- PUT /api/students/:id  (send only what you want to change) ----------
export async function updateStudent(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid student id' });

  const body = req.body || {};
  for (const [key, why] of [
    ['admissionNo', 'The admission number cannot be changed'],
    ['departmentId', 'The department changes through enrollment/transfer, so history is kept'],
    ['guardian', 'Guardian details are changed separately'],
    ['status', 'Use PATCH /api/students/:id/status'],
  ]) {
    if (body[key] !== undefined) return res.status(400).json({ status: 'error', message: why });
  }

  const { errors, v } = validateStudent(body, true);
  if (errors.length) {
    return res.status(400).json({ status: 'error', message: 'Validation failed', errors });
  }
  const columns = Object.keys(v);
  if (columns.length === 0) {
    return res.status(400).json({ status: 'error', message: 'No fields to update' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const old = await client.query(
      `SELECT ${columns.join(', ')}, date_of_birth, admission_date FROM student WHERE student_id = $1 FOR UPDATE`,
      [id]
    );
    if (!old.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Student not found' });
    }
    const dob = v.date_of_birth ?? old.rows[0].date_of_birth;
    const adm = v.admission_date ?? old.rows[0].admission_date;
    if (adm < dob) {
      await client.query('ROLLBACK');
      return res.status(400).json({ status: 'error', message: 'admissionDate cannot be before dateOfBirth' });
    }

    // column names come from our own validated list above, never from the user
    const setSql = columns.map((c, i) => `${c} = $${i + 2}`).join(', ');
    await client.query(`UPDATE student SET ${setSql} WHERE student_id = $1`, [id, ...columns.map((c) => v[c])]);

    const student = await fetchStudent(client, id);
    await client.query('COMMIT');

    const before = {};
    const after = {};
    for (const c of columns) {
      const same = c === 'monthly_fee' ? Number(old.rows[0][c]) === Number(v[c]) : String(old.rows[0][c]) === String(v[c]);
      if (!same) {
        before[c] = old.rows[0][c];
        after[c] = v[c];
      }
    }
    if (Object.keys(after).length > 0) {
      await writeAudit({
        action: 'UPDATE_STUDENT',
        entityType: 'student',
        entityId: id,
        performedBy: req.user.id,
        oldValue: before,
        newValue: after,
        ip: req.ip,
      });
    }

    res.json({ status: 'success', message: 'Student updated', data: student });
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore */
    }
    next(err);
  } finally {
    client.release();
  }
}

// ---------- PATCH /api/students/:id/status   body: { "status": "Active" | "Suspended" } ----------
// Suspended switches the login OFF, Active switches it back ON.
// (Graduated / Withdrawn / Discontinued will come with the Exit step, so history is kept.)
export async function setStudentStatus(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid student id' });

  const newStatus = req.body && req.body.status;
  if (!['Active', 'Suspended'].includes(newStatus)) {
    return res.status(400).json({ status: 'error', message: 'status must be Active or Suspended' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const old = await client.query('SELECT status FROM student WHERE student_id = $1 FOR UPDATE', [id]);
    if (!old.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Student not found' });
    }
    if (!['Active', 'Suspended'].includes(old.rows[0].status)) {
      await client.query('ROLLBACK');
      return res
        .status(409)
        .json({ status: 'error', message: `This student is ${old.rows[0].status}, so the status cannot be changed here` });
    }

    await client.query('UPDATE student SET status = $2 WHERE student_id = $1', [id, newStatus]);
    await client.query('UPDATE user_account SET is_active = $2 WHERE student_id = $1', [id, newStatus === 'Active']);

    const student = await fetchStudent(client, id);
    await client.query('COMMIT');

    await writeAudit({
      action: 'STUDENT_STATUS_CHANGE',
      entityType: 'student',
      entityId: id,
      performedBy: req.user.id,
      oldValue: { status: old.rows[0].status },
      newValue: { status: newStatus },
      ip: req.ip,
    });

    res.json({ status: 'success', message: `Student is now ${newStatus}`, data: student });
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore */
    }
    next(err);
  } finally {
    client.release();
  }
}

// ---------- POST /api/students/:id/account   body: { email, password (optional), username (optional) } ----------
// Makes a login for an existing student who has none. Only an Active student. A generated temporary password is shown only once.
export async function createStudentAccount(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid student id' });

  const { email, password, username } = req.body || {};
  if (!isValidEmail(email)) {
    return res.status(400).json({ status: 'error', message: 'A valid email address is required' });
  }
  if (password !== undefined && password !== null && password !== '') {
    if (!isStrongPassword(password)) {
      return res.status(400).json({
        status: 'error',
        message: 'Password must be 8 to 128 characters and include uppercase, lowercase, and a number',
      });
    }
  }
  if (username !== undefined && username !== null && !isValidUsername(username)) {
    return res.status(400).json({ status: 'error', message: 'username must be 3 to 50 characters: letters, numbers, dot, dash or underscore' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const s = await client.query('SELECT student_id, admission_no, status FROM student WHERE student_id = $1 FOR UPDATE', [id]);
    if (!s.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Student not found' });
    }
    if (s.rows[0].status !== 'Active') {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: `Only an Active student can get a login account. This student is ${s.rows[0].status}` });
    }
    const has = await client.query('SELECT 1 FROM user_account WHERE student_id = $1', [id]);
    if (has.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'This student already has a login account' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const generated = !password;
    const plainPassword = generated ? generateTempPassword() : password;
    const hash = await bcrypt.hash(plainPassword, 12);
    const baseUsername = s.rows[0].admission_no
      ? s.rows[0].admission_no.toLowerCase()
      : deriveUsernameFromEmail(cleanEmail, `student${id}`);
    const finalUsername = username
      ? username.trim()
      : await resolveUniqueUsername(client, baseUsername);

    const acc = await client.query(
      `INSERT INTO user_account (username, email, password_hash, role, student_id, must_change_password, created_by)
       VALUES ($1, $2, $3, 'student', $4, true, $5) RETURNING user_id, username, email, role, must_change_password`,
      [finalUsername, cleanEmail, hash, id, req.user.id]
    );
    await client.query('COMMIT');
    await writeAudit({
      action: 'CREATE_ACCOUNT', entityType: 'user_account', entityId: acc.rows[0].user_id, performedBy: req.user.id,
      newValue: { username: acc.rows[0].username, email: acc.rows[0].email, role: 'student', studentId: id }, ip: req.ip,
    });
    const account = {
      userId: acc.rows[0].user_id,
      username: acc.rows[0].username,
      email: acc.rows[0].email,
      role: acc.rows[0].role,
      mustChangePassword: acc.rows[0].must_change_password,
      tempPassword: plainPassword, // shown ONLY this one time
    };
    res.status(201).json({
      status: 'success',
      message: 'Login account created. Share the credentials with the student.',
      data: { account },
    });
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore */
    }
    next(err);
  } finally {
    client.release();
  }
}

// ---------- PUT /api/students/:id/guardian ----------
// body: { fullName, relationship, contactNumber, occupation, address }  (send only what changes; the CNIC cannot be changed)
// Brothers share one guardian record, so this changes it for all of them. The answer says how many other students are affected.
export async function updateStudentGuardian(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid student id' });
  const b = req.body || {};
  if (b.guardianCnic !== undefined) {
    return res.status(400).json({ status: 'error', message: 'The guardian CNIC cannot be changed. Use "change guardian" to link a different guardian' });
  }
  const errors = [];
  const v = {};
  if (b.fullName !== undefined) {
    const s = typeof b.fullName === 'string' ? b.fullName.trim() : '';
    if (s.length < 2 || s.length > 150) errors.push('fullName must be 2 to 150 characters');
    else v.full_name = s;
  }
  if (b.relationship !== undefined) {
    const s = typeof b.relationship === 'string' ? b.relationship.trim() : '';
    if (s.length < 1 || s.length > 50) errors.push('relationship must be 1 to 50 characters');
    else v.relationship = s;
  }
  if (b.contactNumber !== undefined) {
    if (!isValidPhone(b.contactNumber)) errors.push('contactNumber is not a valid phone number');
    else v.contact_number = b.contactNumber.trim();
  }
  optionalText(b, 'occupation', 'occupation', 100, errors, v);
  optionalText(b, 'address', 'address', 500, errors, v);
  if (!errors.length && !Object.keys(v).length) errors.push('Send at least one field to change');
  if (errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const st = await client.query('SELECT guardian_id FROM student WHERE student_id = $1', [id]);
    if (!st.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Student not found' });
    }
    const gid = st.rows[0].guardian_id;
    const cols = Object.keys(v);
    const old = await client.query(`SELECT ${cols.join(', ')} FROM guardian WHERE guardian_id = $1 FOR UPDATE`, [gid]);
    await client.query(`UPDATE guardian SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE guardian_id = $1`, [gid, ...cols.map((c) => v[c])]);
    const sib = await client.query('SELECT COUNT(*)::int AS n FROM student WHERE guardian_id = $1 AND student_id <> $2', [gid, id]);
    const student = await fetchStudent(client, id);
    await client.query('COMMIT');
    await writeAudit({
      action: 'UPDATE_GUARDIAN', entityType: 'guardian', entityId: gid, performedBy: req.user.id,
      oldValue: old.rows[0], newValue: { ...v, viaStudentId: id, otherStudentsAffected: sib.rows[0].n }, ip: req.ip,
    });
    res.json({
      status: 'success',
      message: sib.rows[0].n ? `Guardian updated. This guardian is also linked to ${sib.rows[0].n} other student(s)` : 'Guardian updated',
      data: { student, otherStudentsAffected: sib.rows[0].n },
    });
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore */
    }
    next(err);
  } finally {
    client.release();
  }
}

// ---------- POST /api/students/:id/change-guardian ----------
// body: { guardian: { guardianCnic, fullName, relationship, contactNumber, occupation, address } }
// Links the student to a different guardian. If that CNIC already exists, the existing guardian is used (its details stay as they are).
// The old guardian record stays in the database for the other students and for history.
export async function changeStudentGuardian(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid student id' });
  const g = validateGuardian(req.body && req.body.guardian);
  if (g.errors.length) return res.status(400).json({ status: 'error', message: 'Validation failed', errors: g.errors });
  const gv = g.v;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const st = await client.query('SELECT guardian_id FROM student WHERE student_id = $1 FOR UPDATE', [id]);
    if (!st.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Student not found' });
    }
    const oldGid = st.rows[0].guardian_id;
    const found = await client.query('SELECT guardian_id FROM guardian WHERE guardian_cnic = $1', [gv.guardian_cnic]);
    let newGid;
    let reused = false;
    if (found.rows[0]) {
      newGid = found.rows[0].guardian_id;
      reused = true;
    } else {
      const ins = await client.query(
        `INSERT INTO guardian (guardian_cnic, full_name, relationship, contact_number, occupation, address)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING guardian_id`,
        [gv.guardian_cnic, gv.full_name, gv.relationship, gv.contact_number, gv.occupation ?? null, gv.address ?? null]
      );
      newGid = ins.rows[0].guardian_id;
    }
    if (newGid === oldGid) {
      await client.query('ROLLBACK');
      return res.status(409).json({ status: 'error', message: 'This student is already linked to this guardian' });
    }
    await client.query('UPDATE student SET guardian_id = $2 WHERE student_id = $1', [id, newGid]);
    const student = await fetchStudent(client, id);
    await client.query('COMMIT');
    await writeAudit({
      action: 'CHANGE_GUARDIAN', entityType: 'student', entityId: id, performedBy: req.user.id,
      oldValue: { guardianId: oldGid }, newValue: { guardianId: newGid, guardianReused: reused }, ip: req.ip,
    });
    res.json({
      status: 'success',
      message: reused ? 'Student linked to the existing guardian with this CNIC' : 'New guardian created and linked to the student',
      data: { student, guardianReused: reused },
    });
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore */
    }
    next(err);
  } finally {
    client.release();
  }
}

// ---------- GET /api/students/:id/documents ----------
export async function listStudentDocuments(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid student id' });

    const exists = await pool.query('SELECT 1 FROM student WHERE student_id = $1', [id]);
    if (!exists.rows[0]) return res.status(404).json({ status: 'error', message: 'Student not found' });

    const { rows } = await pool.query(
      `SELECT document_id, student_id, document_type, file_path, uploaded_by, uploaded_at
         FROM student_document
        WHERE student_id = $1
        ORDER BY uploaded_at DESC, document_id DESC`,
      [id]
    );
    res.json({ status: 'success', data: rows.map(formatDocument) });
  } catch (err) {
    next(err);
  }
}

// ---------- POST /api/students/:id/documents ----------
// body: { documentType (default 'Previous Certificate'), fileDataUrl }
export async function uploadStudentDocument(req, res, next) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ status: 'error', message: 'Invalid student id' });

    const docCheck = validateDocumentInput(req.body || {}, 'Previous Certificate');
    if (docCheck.error) {
      return res.status(400).json({ status: 'error', message: docCheck.error });
    }

    const exists = await pool.query('SELECT 1 FROM student WHERE student_id = $1', [id]);
    if (!exists.rows[0]) return res.status(404).json({ status: 'error', message: 'Student not found' });

    const { rows } = await pool.query(
      `INSERT INTO student_document (student_id, document_type, file_path, uploaded_by)
       VALUES ($1, $2, $3, $4)
       RETURNING document_id, student_id, document_type, file_path, uploaded_by, uploaded_at`,
      [id, docCheck.documentType, docCheck.filePath, req.user.id]
    );

    await writeAudit({
      action: 'UPLOAD_STUDENT_DOCUMENT',
      entityType: 'student_document',
      entityId: rows[0].document_id,
      performedBy: req.user.id,
      newValue: { studentId: id, documentType: docCheck.documentType },
      ip: req.ip,
    });

    res.status(201).json({
      status: 'success',
      message: 'Document uploaded successfully',
      data: formatDocument(rows[0]),
    });
  } catch (err) {
    next(err);
  }
}