import pool from '../../config/db.js';
import { writeAudit } from '../../audit/audit.js';
import { safeRollback } from '../../utils/dbTransaction.js';
import { parseId, isValidPhone } from '../../utils/helper.js';
import { fetchStudent, optionalText, validateGuardian } from './studentHelpers.js';

// ---------- PUT /api/students/:id/guardian ----------
export async function updateStudentGuardian(req, res, next) {
  const id = parseId(req.params.id);
  if (!id) return res.status(400).json({ status: 'error', message: 'Invalid student id' });
  const b = req.body || {};
  if (b.guardianCnic !== undefined) {
    return res.status(400).json({
      status: 'error',
      message: 'The guardian CNIC cannot be changed. Use "change guardian" to link a different guardian',
    });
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
      await safeRollback(client);
      return res.status(404).json({ status: 'error', message: 'Student not found' });
    }
    const gid = st.rows[0].guardian_id;
    const cols = Object.keys(v);
    const old = await client.query(`SELECT ${cols.join(', ')} FROM guardian WHERE guardian_id = $1 FOR UPDATE`, [gid]);
    await client.query(
      `UPDATE guardian SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE guardian_id = $1`,
      [gid, ...cols.map((c) => v[c])]
    );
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
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}

// ---------- POST /api/students/:id/change-guardian ----------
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
      await safeRollback(client);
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
      await safeRollback(client);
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
    await safeRollback(client);
    next(err);
  } finally {
    client.release();
  }
}
