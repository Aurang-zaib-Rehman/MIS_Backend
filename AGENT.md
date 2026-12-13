# AGENT.md — Madrassa MIS Backend Engineering & Git Hygiene Rules

> **Mandatory Engineering Policy** for all Backend (`Node.js` / `Express` / `PostgreSQL`) development, migrations, and Git operations in `Backend/`.

---

## 1. Git & Multi-Repository Hygiene Rules (PERMANENT)

1. **Strict Independent Repositories:**
   - `Backend/` is an independent Git repository synced **ONLY** with `https://github.com/Aurang-zaib-Rehman/MIS_Backend`.
   - `Frontend/` is an independent Git repository synced **ONLY** with `https://github.com/Aurang-zaib-Rehman/MIS_Frontend`.
   - Always run `git` commands independently inside `Backend/` for backend changes and inside `Frontend/` for frontend changes. **Never** mix commits, branches, or remotes between the two repositories.
2. **Pre-Commit Security Verification:**
   - Always inspect `git status` and `git diff --cached` before committing.
   - **NEVER** stage, commit, or push `.env`, `.env.*` (except `.env.example`), `node_modules/`, `*.log`, or temporary scratch scripts.
   - Keep `.gitignore` updated so local credentials (`DB_PASSWORD`, `JWT_SECRET`, etc.) are never exposed to Git history.

---

## 2. Backend Coding & Security Standards

1. **Parameterized SQL Only:** Always pass user inputs as `$1, $2, ...` parameters to `pg` queries — never interpolate user input into SQL strings.
2. **Consistent API Envelope:** Follow the `{ status: 'success' | 'error', message, data }` response contract and let PostgreSQL errors flow through `src/utils/dberrors.js` (`mapDbError`).
3. **Audit Logging:** Record state-changing and authentication events using `writeAudit()` (`src/audit/audit.js`) without ever logging plaintext passwords, hashes, or tokens.
4. **Database Schema & Migrations:**
   - Keep `database/02_create_schema_and_tables.sql` aligned with the live 38-table schema for fresh setups.
   - Provide idempotent, non-destructive numbered SQL migration scripts (e.g., `database/04_add_email_to_user_account.sql`) and document them in `database/README.md` for existing installations.
5. **Authentication & RBAC:**
   - All login/account workflows authenticate via `email + password` (`lower(email)` unique via `uq_user_email_ci`), while retaining `username` for backward compatibility.
   - Protect every private route with `authenticate` and explicit `authorize(...)` role middleware from `src/middleware/auth.js`.
