-- ============================================================================
-- Madrassa MIS - 01_create_database.sql
-- Database Creation Script
-- Target Database: Madrassa
-- ============================================================================
--
-- EXECUTION INSTRUCTIONS:
--   psql (connected to default 'postgres' database):
--     psql -U postgres -f 01_create_database.sql
--
--   pgAdmin 4:
--     Open Query Tool on the 'postgres' database and execute:
--     CREATE DATABASE "Madrassa" WITH ENCODING = 'UTF8';
--     (Note: \gexec below is a psql meta-command; in pgAdmin run the CREATE DATABASE statement directly.)
-- ============================================================================

SELECT 'CREATE DATABASE "Madrassa" WITH ENCODING = ''UTF8'''
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'Madrassa')\gexec

COMMENT ON DATABASE "Madrassa" IS 'Madrassa Management Information System (MIS) Primary Database';

-- Next step: connect to the "Madrassa" database (\c Madrassa) and run 02_create_schema_and_tables.sql
