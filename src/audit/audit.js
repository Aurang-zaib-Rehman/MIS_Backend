import pool from '../config/db.js';

// Writes one line into audit_log. If writing fails, it only prints the error,
// so the user's request is never blocked by a logging problem.
export async function writeAudit({
  action,
  entityType,
  entityId = null,
  performedBy = null,
  oldValue = null,
  newValue = null,
  ip = null,
}) {
  try {
    await pool.query(
      `INSERT INTO audit_log
         (action, entity_type, entity_id, performed_by, old_value, new_value, ip_address)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        action,
        entityType,
        entityId === null ? null : String(entityId),
        performedBy,
        oldValue,
        newValue,
        ip,
      ]
    );
  } catch (err) {
    console.error('Audit log write failed:', err.message);
  }
}