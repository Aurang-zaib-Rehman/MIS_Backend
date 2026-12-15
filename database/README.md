# Madrassa Management Information System (MIS) — Database Setup Guide

This directory contains the reproducible PostgreSQL setup scripts for the **Madrassa MIS 38-table relational schema** (including `btree_gist` clash-prevention constraints, sequences, database triggers, and reporting views).

---

## 1. Directory Structure

```text
Backend/database/
├── 01_create_database.sql             # Step 1: Creates the "Madrassa" database (UTF8)
├── 02_create_schema_and_tables.sql    # Step 2: Extension, 38 tables, 4 sequences, 7 triggers, 5 views
├── 03_seed_initial_data.sql           # Step 3: Initial admin account (user_account) & baseline expense categories
├── 04_add_email_to_user_account.sql   # Migration: Idempotent upgrade adding user_account.email on existing DBs
├── 06_room_block_uniqueness.sql       # Migration: Block-scoped room uniqueness & user_account.profile_picture
└── README.md                          # Setup and verification guide
```

---

## 2. Prerequisites

1. **PostgreSQL 14, 15, or 16+** installed and running locally.
2. **PostgreSQL Client:** `psql` CLI or **pgAdmin 4**.
3. **Node.js 18+** (for running the backend API server and `Createadmin/admin.js`).

---

## 3. Execution Order

> **Fresh Setup Note:** `02_create_schema_and_tables.sql` must be executed in an **empty** database. If resetting an existing development database, wipe the public schema first:
> ```sql
> DROP SCHEMA public CASCADE;
> CREATE SCHEMA public;
> ```

### Method A: PostgreSQL Command Line (`psql`) — Recommended

Navigate to `Backend/database/` and run the scripts in exact order:

```powershell
# Step 1: Create the "Madrassa" database (connects to default 'postgres' database)
psql -U postgres -f 01_create_database.sql

# Step 2: Create extension, 38 tables, sequences, constraints, triggers, and views
psql -U postgres -d Madrassa -f 02_create_schema_and_tables.sql

# Step 3: Seed initial admin account and baseline expense categories
psql -U postgres -d Madrassa -f 03_seed_initial_data.sql
```

### Method B: pgAdmin 4 (GUI)

1. Open **pgAdmin 4** and connect to your PostgreSQL server.
2. **Step 1 — Create Database:**
   - Right-click **Databases** → **Create** → **Database…** → Name: `Madrassa`, Encoding: `UTF8` (or run `CREATE DATABASE "Madrassa" WITH ENCODING = 'UTF8';` in the `postgres` Query Tool; note that `\gexec` in `01_create_database.sql` is a `psql`-only command).
3. **Step 2 — Create Schema & Objects:**
   - Right-click the `Madrassa` database → **Query Tool**.
   - Open and execute `02_create_schema_and_tables.sql` (`F5`).
4. **Step 3 — Seed Initial Data:**
   - In the same `Madrassa` Query Tool, open and execute `03_seed_initial_data.sql` (`F5`).

### Upgrading an Existing Database (Without Dropping Tables)

If your local `Madrassa` database was created **before** `user_account.email` was added, run the idempotent migration script below instead of recreating the database:

```powershell
psql -U postgres -d Madrassa -f 04_add_email_to_user_account.sql
psql -U postgres -d Madrassa -f 06_room_block_uniqueness.sql
```

*(In pgAdmin 4, open the `Madrassa` Query Tool and execute `04_add_email_to_user_account.sql` and `06_room_block_uniqueness.sql`.)*
- `04_add_email_to_user_account.sql` adds `email VARCHAR(150) NOT NULL`, backfills existing rows with `lower(username) || '@madrassa.edu.pk'`, and creates `uq_user_email_ci`.
- `06_room_block_uniqueness.sql` replaces global `room_room_name_key` with block-scoped `uq_room_name_building` (allowing the same room name in different blocks/buildings) and adds `user_account.profile_picture`.

### Alternative / Additional Admin Creation via Node CLI

You can create additional admin accounts at any time from `Backend/`:

```powershell
cd F:\FYP\Project\Madrassa-MIS\Backend
node Createadmin/admin.js <email> <password> [username]
```
*(Requires a valid email address and password >= 8 chars; `username` is optional and auto-derived from the email prefix if omitted. Passwords are hashed with `bcryptjs` at 12 rounds.)*

---

## 4. Post-Setup Verification Queries

Run these queries in the `Madrassa` database after Step 2 to verify everything installed cleanly:

```sql
-- Should return 38
SELECT COUNT(*) AS table_count
  FROM information_schema.tables
 WHERE table_schema = 'public' AND table_type = 'BASE TABLE';

-- Should return 5
SELECT COUNT(*) AS view_count
  FROM information_schema.views
 WHERE table_schema = 'public';

-- Should return 7 user triggers
SELECT trigger_name, event_object_table
  FROM information_schema.triggers
 WHERE trigger_schema = 'public'
 ORDER BY event_object_table, trigger_name;
```

---

## 5. Backend Environment Configuration

Ensure `Backend/.env` defines all keys shown in `Backend/.env.example`:

- `PORT` (default `5000`)
- `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`
- `JWT_SECRET` (**must be at least 32 characters**, enforced on server startup in `server.js`)
- `JWT_EXPIRES_IN` (default `8h`)
- `CORS_ORIGIN` (e.g. `http://localhost:5173`)

Verify connectivity once the server is running:
- `GET http://localhost:5000/api/health`
- `GET http://localhost:5000/api/db-test` *(Admin Bearer token required — returns `table_count: 38`)*
