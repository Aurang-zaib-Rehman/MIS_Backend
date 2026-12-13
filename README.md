# Madrassa Management Information System (MIS) - Backend

RESTful API server and 38-table PostgreSQL database powering the **Madrasa Uloom-e-Islamia Management Information System**. Supports role-based portals for **Admin**, **Teacher**, and **Student** accounts with ACID-safe financial workflows, clash-free timetabling, exam verification and publishing, attendance tracking, and comprehensive audit logging.

---

## Tech Stack

- **Runtime & Framework:** Node.js (ES Modules) + Express 5 (`express`)
- **Database:** PostgreSQL (`pg` connection pool, parameterized SQL queries, views, sequences, and triggers)
- **Authentication & Security:** JSON Web Tokens (`jsonwebtoken`), `bcryptjs` password hashing, `cors`, `dotenv`, strict security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Cache-Control: no-store`), `x-powered-by` disabled, and `100kb` JSON payload cap

---

## Core Security & Database Guarantees

- **Email + Password Authentication:** Case-insensitive unique indexing on `user_account.email` (`uq_user_email_ci`), `bcryptjs` password hashing, and Bearer JWT authentication (`Authorization: Bearer <token>`).
- **Account Lockout & Mandatory Password Change:** Automatic 15-minute lockout after 5 consecutive failed login attempts and enforced first-login password rotation via `must_change_password`.
- **Role-Based Access Control (RBAC):** Dedicated `authenticate` and `authorize(...)` middleware guarding Admin, Teacher, and Student endpoints, with self-service scoping under `/api/portal/*`.
- **Audit Trail (`audit_log`):** Records administrative, authentication, mark correction, discount, cancellation, and financial actions with actor ID, old/new values, and client IP.
- **PostgreSQL Integrity & Business Rules:**
  - Parameterized SQL (`$1, $2...`) across all queries to prevent SQL injection.
  - Explicit `BEGIN` / `COMMIT` / `ROLLBACK` transactions with row-level `FOR UPDATE` locks on fee payments, payroll disbursements, donations, expenses, and competition transitions.
  - Timetable overlap prevention using PostgreSQL `btree_gist` exclusion constraints (teacher, room, and Darja clash checks).
  - Automated 3-consecutive-Late to Absent attendance conversion and soft-status history preservation (no destructive financial or academic record deletion).

---

## API Modules Overview

| Route Prefix | Access | Purpose |
|---|---|---|
| `/api/health`, `/api/db-test` | Public / Admin | Server health check and PostgreSQL connectivity verification |
| `/api/auth` | Public / Authenticated | Login (`email` + `password`), current user (`/me`), and password change |
| `/api/users` | Admin | Activate/deactivate user accounts and issue password resets |
| `/api/staff` | Admin | Staff/teacher records, status lifecycle, and portal account creation |
| `/api/departments`, `/api/sessions`, `/api/darjas`, `/api/courses`, `/api/rooms` | Authenticated / Admin | Core academic hierarchy, sessions, subjects, and classrooms |
| `/api/students`, `/api/enrollments`, `/api/exit-records` | Admin | Admissions, guardian management, Darja enrollments/transfers, and exit (`Kharij`) records |
| `/api/assignments`, `/api/timetable`, `/api/class-sessions` | Admin | Teacher-subject assignments, clash-free weekly timetable, and dated class session generation |
| `/api/attendance`, `/api/staff-attendance` | Admin / Teacher | Student class attendance, edit windows, and daily/monthly staff attendance |
| `/api/exams`, `/api/marks`, `/api/results`, `/api/promotions` | Admin / Teacher | Exam scheduling, teacher marks entry, admin verify/send-back/publish/correct workflow, and annual promotions |
| `/api/fee-structures`, `/api/fee-vouchers`, `/api/fee-payments`, `/api/fee-reports` | Admin | Fee rates, monthly voucher generation, discounts/cancellations, payment receipts, dues, defaulters, and collection summaries |
| `/api/payroll` | Admin | Monthly payroll generation (with optional absence deductions), adjustments, and salary payments |
| `/api/donors`, `/api/fundraising`, `/api/donations`, `/api/expenses`, `/api/finance-reports` | Admin | Donor directory, fundraising campaigns, donation receipts, expense categories, funding-validated expenses, and cashflow reports |
| `/api/competitions`, `/api/judging` | Admin / Teacher | Competition criteria, judging panels, student participants, scoring, and result publication |
| `/api/announcements`, `/api/calendar` | Authenticated / Admin | Targeted institutional notices and academic calendar events |
| `/api/dashboard`, `/api/reports` | Admin | Live Admin dashboard KPIs and printable/CSV reports (`?format=json|csv`) |
| `/api/portal/*` | Teacher / Student | Scoped self-service dashboards, profiles, timetables, attendance, results, fees, and salary views |

---

## Project Structure

```text
Backend/
├── server.js                   # Express app setup, security headers, route registration, startup checks
├── package.json                # Dependencies and start/dev scripts
├── .env.example                # Safe environment variable template
├── Createadmin/
│   └── admin.js                # CLI script to create Admin accounts
├── database/
│   ├── 01_create_database.sql
│   ├── 02_create_schema_and_tables.sql
│   ├── 03_seed_initial_data.sql
│   ├── 04_add_email_to_user_account.sql
│   └── README.md               # Detailed PostgreSQL and pgAdmin setup guide
└── src/
    ├── audit/                  # Centralized audit_log writer
    ├── config/                 # PostgreSQL pool configuration (db.js)
    ├── controller/             # Domain business logic and SQL transactions
    ├── middleware/             # JWT authentication and role authorization
    ├── routes/                 # Modular Express route definitions
    └── utils/                  # Validation helpers and PostgreSQL error mappers
```

---

## Database Setup & Migrations

Prerequisites: **PostgreSQL 14+** (`psql` CLI or pgAdmin 4) and **Node.js 18+**.

Run the ordered SQL scripts inside `Backend/database/` (see `Backend/database/README.md` for pgAdmin steps and verification queries):

```powershell
cd Backend/database

# 1. Create the "Madrassa" database (UTF8)
psql -U postgres -f 01_create_database.sql

# 2. Create extension (btree_gist), 38 tables, 4 sequences, 7 triggers, and 5 views
psql -U postgres -d Madrassa -f 02_create_schema_and_tables.sql

# 3. Seed initial Admin account and baseline expense categories
psql -U postgres -d Madrassa -f 03_seed_initial_data.sql
```

If upgrading an existing database created before `user_account.email` was added, run the idempotent migration instead of dropping tables:

```powershell
psql -U postgres -d Madrassa -f 04_add_email_to_user_account.sql
```

### Creating an Admin Account via CLI

```powershell
cd Backend
node Createadmin/admin.js <email> <password> [username]
```

---

## Environment Setup & Local Development

### 1. Configure Environment Variables
Copy `.env.example` to `.env` inside `Backend/` and fill in your local PostgreSQL credentials and a strong random `JWT_SECRET` (minimum 32 characters, enforced at startup):

```env
PORT=5000
DB_HOST=localhost
DB_PORT=5432
DB_NAME=Madrassa
DB_USER=postgres
DB_PASSWORD=your_local_password
JWT_SECRET=replace_with_a_strong_random_secret_at_least_32_chars
JWT_EXPIRES_IN=1d
CORS_ORIGIN=http://localhost:5173
```

> Never commit `.env` or `node_modules/` to Git.

### 2. Install Dependencies & Start Server

```bash
npm install

# Development (auto-restart with nodemon)
npm run dev

# Production / standard start
npm start
```

Verify the server is running:
- `GET http://localhost:5000/api/health`
- `GET http://localhost:5000/api/db-test` (requires Admin `Authorization: Bearer <token>`, returns `table_count: 38`)
