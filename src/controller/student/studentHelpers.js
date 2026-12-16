import { normalizeCnic, isValidPhone, isValidDate } from '../../utils/helper.js';

export const STUDENT_STATUSES = ['Active', 'Suspended', 'Graduated', 'Withdrawn', 'Discontinued'];

const MAX_DOCUMENT_DATA_LENGTH = 2200000; // ~1.5 MB binary encoded as base64 data URL
const DOCUMENT_DATA_RE = /^data:(image\/(jpeg|jpg|png|webp)|application\/pdf);base64,[A-Za-z0-9+/=]+$/;

export function validateDocumentInput(doc, defaultType = 'Previous Certificate') {
  if (!doc || typeof doc !== 'object') {
    return { error: 'Document payload must be an object with fileDataUrl' };
  }
  const rawType =
    doc.documentType === undefined || doc.documentType === null || doc.documentType === ''
      ? defaultType
      : doc.documentType;
  if (typeof rawType !== 'string' || rawType.trim().length < 1 || rawType.trim().length > 50) {
    return { error: 'documentType must be 1 to 50 characters' };
  }
  const dataUrl = typeof doc.fileDataUrl === 'string' ? doc.fileDataUrl.trim() : '';
  if (!dataUrl) return { error: 'fileDataUrl is required' };
  if (dataUrl.length > MAX_DOCUMENT_DATA_LENGTH) {
    return { error: 'Document file is too large (maximum 1.5 MB)' };
  }
  if (!DOCUMENT_DATA_RE.test(dataUrl)) {
    return { error: 'Document must be a valid PDF, JPG, PNG, or WebP file' };
  }
  return { documentType: rawType.trim(), filePath: dataUrl };
}

export const formatDocument = (r) => ({
  id: r.document_id,
  studentId: r.student_id,
  documentType: r.document_type,
  fileDataUrl: r.file_path,
  uploadedBy: r.uploaded_by,
  uploadedAt: r.uploaded_at,
});

export const SELECT_STUDENT = `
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

export function formatStudent(r) {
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

export async function fetchStudent(db, id) {
  const { rows } = await db.query(`${SELECT_STUDENT} WHERE s.student_id = $1`, [id]);
  return rows[0] ? formatStudent(rows[0]) : null;
}

export function optionalText(body, key, col, max, errors, v) {
  if (body[key] === undefined) return;
  if (body[key] === null || body[key] === '') {
    v[col] = null;
  } else if (typeof body[key] !== 'string' || body[key].trim().length > max) {
    errors.push(`${key} must be text up to ${max} characters`);
  } else {
    v[col] = body[key].trim();
  }
}

export function validateStudent(body, partial) {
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
    } else v.admission_no = body.admissionNo.trim();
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
    } else v.monthly_fee = n;
  }
  if (has('cnicFormB')) {
    if (body.cnicFormB === null || body.cnicFormB === '') v.cnic_form_b = null;
    else {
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

export function validateGuardian(g) {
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
