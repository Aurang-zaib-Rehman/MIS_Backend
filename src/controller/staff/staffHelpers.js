import bcrypt from 'bcryptjs';
import {
  normalizeCnic,
  isValidPhone,
  isValidDate,
  deriveUsernameFromEmail,
  resolveUniqueUsername,
  generateTempPassword,
} from '../../utils/helper.js';

export const STAFF_STATUSES = ['Active', 'Inactive', 'Resigned', 'Terminated'];

export const STAFF_FIELDS = `staff_id, full_name, cnic, contact_number, designation,
                      basic_salary, hire_date, qualification, address, status`;

export function formatStaff(r) {
  const out = {
    id: r.staff_id,
    fullName: r.full_name,
    cnic: r.cnic,
    contactNumber: r.contact_number,
    designation: r.designation,
    basicSalary: Number(r.basic_salary),
    hireDate: r.hire_date,
    qualification: r.qualification,
    address: r.address,
    status: r.status,
  };
  if ('user_id' in r) {
    out.account = r.user_id
      ? {
          userId: r.user_id,
          username: r.username,
          email: r.email,
          isActive: r.account_active,
          mustChangePassword: r.must_change_password,
          lastLoginAt: r.last_login_at,
        }
      : null;
  }
  return out;
}

// Checks the body. partial = true for updates (only the sent fields are checked).
export function validateStaff(body, partial) {
  const errors = [];
  const v = {};
  const has = (k) => body[k] !== undefined;

  if (!partial) {
    for (const k of ['fullName', 'cnic', 'contactNumber', 'designation', 'hireDate']) {
      if (!has(k)) errors.push(`${k} is required`);
    }
  }
  if (has('fullName')) {
    const s = typeof body.fullName === 'string' ? body.fullName.trim() : '';
    if (s.length < 2 || s.length > 150) errors.push('fullName must be 2 to 150 characters');
    else v.full_name = s;
  }
  if (has('cnic')) {
    const c = normalizeCnic(body.cnic);
    if (!c) errors.push('cnic must be 13 digits, like 17301-1234567-1');
    else v.cnic = c;
  }
  if (has('contactNumber')) {
    if (!isValidPhone(body.contactNumber)) errors.push('contactNumber is not a valid phone number');
    else v.contact_number = body.contactNumber.trim();
  }
  if (has('designation')) {
    const s = typeof body.designation === 'string' ? body.designation.trim() : '';
    if (s.length < 1 || s.length > 100) errors.push('designation must be 1 to 100 characters');
    else v.designation = s;
  }
  if (has('basicSalary')) {
    const n = Number(body.basicSalary);
    if (body.basicSalary === null || body.basicSalary === '' || !Number.isFinite(n) || n < 0 || n > 99999999.99) {
      errors.push('basicSalary must be a number, 0 or more');
    } else v.basic_salary = n;
  }
  if (has('hireDate')) {
    if (!isValidDate(body.hireDate)) errors.push('hireDate must be a real date like 2026-01-31');
    else v.hire_date = body.hireDate;
  }
  for (const [key, col, max] of [
    ['qualification', 'qualification', 200],
    ['address', 'address', 500],
  ]) {
    if (has(key)) {
      if (body[key] === null || body[key] === '') v[col] = null;
      else if (typeof body[key] !== 'string' || body[key].trim().length > max) {
        errors.push(`${key} must be text up to ${max} characters`);
      } else v[col] = body[key].trim();
    }
  }
  return { errors, v };
}

// Makes a teacher login account inside an open transaction.
export async function insertTeacherAccount(client, staffId, { email, password, username }, createdBy) {
  const cleanEmail = email.trim().toLowerCase();
  const finalUsername = username
    ? username.trim()
    : await resolveUniqueUsername(client, deriveUsernameFromEmail(cleanEmail, `teacher${staffId}`));

  const plainPassword = !password ? generateTempPassword() : password;
  const hash = await bcrypt.hash(plainPassword, 12);

  const { rows } = await client.query(
    `INSERT INTO user_account
       (username, email, password_hash, role, staff_id, must_change_password, created_by)
     VALUES ($1, $2, $3, 'teacher', $4, true, $5)
     RETURNING user_id, username, email, role, must_change_password`,
    [finalUsername, cleanEmail, hash, staffId, createdBy]
  );

  return {
    userId: rows[0].user_id,
    username: rows[0].username,
    email: rows[0].email,
    role: rows[0].role,
    mustChangePassword: rows[0].must_change_password,
    tempPassword: plainPassword,
  };
}
