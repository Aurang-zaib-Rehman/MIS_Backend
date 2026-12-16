import pool from '../../config/db.js';
import { writeAudit } from '../../audit/audit.js';
import { parseId } from '../../utils/helper.js';
import { formatDocument, validateDocumentInput } from './studentHelpers.js';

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
