import bcrypt from 'bcryptjs';
import pool from '../src/config/db.js';

const [username, password] = process.argv.slice(2);

async function main() {
  if (!username || !password) {
    console.log('Usage: node src/scripts/createAdmin.js <username> <password>');
    return;
  }
  if (username.length < 3) {
    console.log('Username must be at least 3 characters.');
    return;
  }
  if (password.length < 8) {
    console.log('Password must be at least 8 characters.');
    return;
  }

  const exists = await pool.query(
    'SELECT 1 FROM user_account WHERE lower(username) = lower($1)',
    [username]
  );
  if (exists.rowCount > 0) {
    console.log(`Username "${username}" already exists. Nothing was created.`);
    return;
  }

  const passwordHash = await bcrypt.hash(password, 12);

  const result = await pool.query(
    `INSERT INTO user_account
       (username, password_hash, role, must_change_password, password_changed_at)
     VALUES ($1, $2, 'admin', false, now())
     RETURNING user_id, username, role`,
    [username, passwordHash]
  );

  console.log('Admin created:', result.rows[0]);
}

main()
  .catch((err) => console.error('Error:', err.message))
  .finally(() => pool.end());