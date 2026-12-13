-- ============================================================================
-- Madrassa MIS - 03_seed_initial_data.sql
-- Initial Admin Account & Baseline Lookup Data
-- Target Database: Madrassa (38-table schema)
-- ============================================================================
--
-- Safe to run multiple times (idempotent).
--
-- Default Admin Credentials seeded below (bcrypt, 12 salt rounds):
--   Email    : admin@madrassa.edu.pk
--   Username : admin
--   Password : Admin@1234
--
-- IMPORTANT: Change this password after first login via POST /api/auth/change-password,
-- or create a custom admin account instead using the backend CLI utility:
--   node Createadmin/admin.js <email> <password> [username]
-- ============================================================================

BEGIN;

-- 1. Initial Super Admin Account (compatible with user_account & chk_role_link)
INSERT INTO user_account (
    username,
    email,
    password_hash,
    role,
    is_active,
    must_change_password,
    password_changed_at
)
SELECT
    'admin',
    'admin@madrassa.edu.pk',
    '$2b$12$Sctk1NA1mRn3i7wTKxofj.fT14y.ic.fLD8V6D5fTT.ExWP5/npS6',
    'admin',
    TRUE,
    FALSE,
    now()
WHERE NOT EXISTS (
    SELECT 1
      FROM user_account
     WHERE lower(email) = 'admin@madrassa.edu.pk'
        OR lower(username) = 'admin'
);

-- 2. Baseline Operational Expense Categories (idempotent lookup values)
INSERT INTO expense_category (category_name, description) VALUES
    ('Utilities',           'Electricity, gas, water, and internet bills'),
    ('Kitchen & Mess',      'Daily student meals, groceries, and Matbakh supplies'),
    ('Maintenance',         'Building repairs, hostel upkeep, and sanitation'),
    ('Books & Stationery',  'Islamic textbooks, registers, exam papers, and office supplies'),
    ('Staff Welfare',       'Allowances, medical support, and faculty hospitality'),
    ('Miscellaneous',       'Other approved administrative and institutional expenses')
ON CONFLICT (category_name) DO NOTHING;

COMMIT;
