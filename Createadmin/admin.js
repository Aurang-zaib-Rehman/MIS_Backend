import bcrypt from 'bcryptjs';
import pool from '../src/config/db.js';
import { isValidEmail, isValidUsername, deriveUsernameFromEmail } from '../src/utils/helper.js';

const [rawEmail, password, rawUsername] = process.argv.slice(2);

async function main() {
  if (!rawEmail || !password) {
    console.log('Usage: node Createadmin/admin.js <email> <password> [username]');
    return;
  }

  const email = rawEmail.trim().toLowerCase();
  if (!isValidEmail(email)) {
    console.log('Please provide a valid email address (e.g., admin@madrassa.edu.pk).');
    return;
  }

  const username = rawUsername
    ? rawUsername.trim()
    : deriveUsernameFromEmail(email, 'admin');

  if (!isValidUsername(username)) {
    console.log('Username must be 3 to 50 characters: letters, numbers, dot, dash or underscore.');
    return;
  }
  if (password.length < 8) {
    console.log('Password must be at least 8 characters.');
    return;
  }

  const exists = await pool.query(
    'SELECT user_id, username, email FROM user_account WHERE lower(email) = lower($1) OR lower(username) = lower($2)',
    [email, username]
  );
  if (exists.rowCount > 0) {
    console.log(`An account with email "${email}" or username "${username}" already exists. Nothing was created.`);
    return;
  }

  const passwordHash = await bcrypt.hash(password, 12);

  const result = await pool.query(
    `INSERT INTO user_account
       (username, email, password_hash, role, must_change_password, password_changed_at)
     VALUES ($1, $2, $3, 'admin', false, now())
     RETURNING user_id, username, email, role`,
    [username, email, passwordHash]
  );

  console.log('Admin created:', result.rows[0]);
}

main()
  .catch((err) => console.error('Error:', err.message))
  .finally(() => pool.end());