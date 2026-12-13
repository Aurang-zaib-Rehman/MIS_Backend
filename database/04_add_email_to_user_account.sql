-- ============================================================================
-- Madrassa MIS - 04_add_email_to_user_account.sql
-- Non-Destructive Idempotent Migration: Add Email Column to user_account
-- Target Database: Madrassa (existing 38-table installations)
-- ============================================================================
--
-- Purpose:
--   Safely adds the `email` column and case-insensitive unique index
--   (`uq_user_email_ci`) to an existing `Madrassa` database without dropping
--   or recreating tables.
--
--   - Fresh setups running `02_create_schema_and_tables.sql` already include
--     `email` and `uq_user_email_ci`, and running this script on them is a
--     safe no-op.
--   - Existing databases with prior `user_account` rows get backfilled using
--     `lower(username) || '@madrassa.edu.pk'` (e.g., `admin` ->
--     `admin@madrassa.edu.pk`).
-- ============================================================================

BEGIN;

-- 1. Add email column if it does not already exist
ALTER TABLE user_account
    ADD COLUMN IF NOT EXISTS email VARCHAR(150);

-- 2. Backfill any existing accounts that do not yet have an email
UPDATE user_account
   SET email = lower(username) || '@madrassa.edu.pk'
 WHERE email IS NULL
    OR btrim(email) = '';

-- 3. Enforce NOT NULL constraint
ALTER TABLE user_account
    ALTER COLUMN email SET NOT NULL;

-- 4. Enforce case-insensitive uniqueness on email
CREATE UNIQUE INDEX IF NOT EXISTS uq_user_email_ci
    ON user_account (lower(email));

COMMIT;
