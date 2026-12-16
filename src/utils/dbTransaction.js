import pool from '../config/db.js';

// Safely rolls back an open transaction without masking the original error.
export async function safeRollback(client) {
  try {
    await client.query('ROLLBACK');
  } catch {
    /* ignore rollback errors */
  }
}

/**
 * Runs a callback inside a PostgreSQL transaction (BEGIN / COMMIT / ROLLBACK).
 * If the callback returns { rolledBack: true } (for early HTTP error exits),
 * rollback is executed instead of commit. Always releases the client.
 */
export async function withTransaction(callback) {
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    if (result && result.rolledBack) {
      await safeRollback(client);
      return result;
    }
    await client.query('COMMIT');
    committed = true;
    return result;
  } catch (err) {
    if (!committed) {
      await safeRollback(client);
    }
    throw err;
  } finally {
    client.release();
  }
}
