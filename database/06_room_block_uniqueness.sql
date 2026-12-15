-- =====================================================================
--  Migration 06: Block-Scoped Room Uniqueness & User Profile Picture
--  Idempotent migration safe to run on existing "Madrassa" databases.
-- =====================================================================

BEGIN;

-- 1) Replace global unique(room_name) with case/whitespace-insensitive
--    uniqueness scoped by (room_name, building/block).
ALTER TABLE room DROP CONSTRAINT IF EXISTS room_room_name_key;

CREATE UNIQUE INDEX IF NOT EXISTS uq_room_name_building
    ON room (LOWER(TRIM(room_name)), COALESCE(LOWER(TRIM(building)), ''));

-- 2) Allow Admin (and any user_account) to store a profile picture directly.
ALTER TABLE user_account
    ADD COLUMN IF NOT EXISTS profile_picture TEXT;

COMMIT;
