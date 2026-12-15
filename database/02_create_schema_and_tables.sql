-- =====================================================================
--  MADRASSA MIS  -  PostgreSQL schema
--  Built from: "MIS Chen Notation Fully Integrated ER Model"
--  Run this ONCE in an EMPTY database (pgAdmin -> Query Tool -> F5).
--
--  If it fails half-way, run:  ROLLBACK;   then fix and run again.
--  To wipe everything and start again (empty database only!):
--      DROP SCHEMA public CASCADE;  CREATE SCHEMA public;
-- =====================================================================

BEGIN;

-- Needed so the database itself can block teacher / room / class clashes
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- =====================================================================
-- 1. CORE LOOKUPS
-- =====================================================================

CREATE TABLE department (
    department_id    INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    department_name  VARCHAR(100) NOT NULL UNIQUE,          -- e.g. Dars-e-Nizami
    description      TEXT
);

CREATE TABLE academic_session (
    session_id    INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    session_name  VARCHAR(50) NOT NULL UNIQUE,              -- e.g. 2026-2027
    start_date    DATE NOT NULL,
    end_date      DATE NOT NULL,
    status        VARCHAR(10) NOT NULL DEFAULT 'Active'
                  CHECK (status IN ('Active','Closed')),
    CONSTRAINT chk_session_dates CHECK (end_date > start_date)
);
-- only ONE session can be Active at a time
CREATE UNIQUE INDEX uq_one_active_session ON academic_session ((true)) WHERE status = 'Active';

CREATE TABLE room (
    room_id    INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    room_name  VARCHAR(50) NOT NULL,
    capacity   INT CHECK (capacity > 0),
    building   VARCHAR(100)
);
CREATE UNIQUE INDEX uq_room_name_building
    ON room (LOWER(TRIM(room_name)), COALESCE(LOWER(TRIM(building)), ''));

-- =====================================================================
-- 2. PEOPLE  (guardian, staff/teacher, student)
-- =====================================================================

CREATE TABLE guardian (
    guardian_id     INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    guardian_cnic   VARCHAR(15) NOT NULL UNIQUE
                    CHECK (guardian_cnic ~ '^[0-9]{5}-[0-9]{7}-[0-9]$'),
    full_name       VARCHAR(150) NOT NULL,
    relationship    VARCHAR(50)  NOT NULL,                  -- Father, Uncle, ...
    contact_number  VARCHAR(20)  NOT NULL,
    occupation      VARCHAR(100),
    address         TEXT
);

CREATE TABLE staff (                                         -- STAFF / TEACHER
    staff_id        INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    full_name       VARCHAR(150) NOT NULL,
    cnic            VARCHAR(15)  NOT NULL UNIQUE
                    CHECK (cnic ~ '^[0-9]{5}-[0-9]{7}-[0-9]$'),
    contact_number  VARCHAR(20)  NOT NULL,
    designation     VARCHAR(100) NOT NULL,                  -- Teacher, Accountant, ...
    basic_salary    NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (basic_salary >= 0),
    hire_date       DATE NOT NULL,
    qualification   VARCHAR(200),
    address         TEXT,
    profile_picture TEXT,                                    -- file path / URL
    status          VARCHAR(12) NOT NULL DEFAULT 'Active'
                    CHECK (status IN ('Active','Inactive','Resigned','Terminated'))
);

CREATE TABLE student (
    student_id         INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    admission_no       VARCHAR(30)  NOT NULL UNIQUE,
    full_name          VARCHAR(150) NOT NULL,
    date_of_birth      DATE NOT NULL,
    admission_date     DATE NOT NULL,
    current_address    TEXT NOT NULL,
    permanent_address  TEXT,
    monthly_fee        NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (monthly_fee >= 0),
    cnic_form_b        VARCHAR(15) UNIQUE
                       CHECK (cnic_form_b ~ '^[0-9]{5}-[0-9]{7}-[0-9]$'),
    contact_number     VARCHAR(20),
    emergency_contact  VARCHAR(20),
    status             VARCHAR(15) NOT NULL DEFAULT 'Active'
                       CHECK (status IN ('Active','Suspended','Graduated','Withdrawn','Discontinued')),
    profile_picture    TEXT,
    guardian_id        INT NOT NULL REFERENCES guardian(guardian_id),
    department_id      INT NOT NULL REFERENCES department(department_id),   -- current department
    CONSTRAINT chk_student_dates CHECK (admission_date >= date_of_birth)
);
CREATE INDEX idx_student_guardian   ON student(guardian_id);
CREATE INDEX idx_student_department ON student(department_id);
CREATE INDEX idx_student_status     ON student(status);

-- =====================================================================
-- 3. LOGIN ACCOUNTS + ROLE BASED ACCESS  (admin creates every account)
--    role = 'admin'   -> staff_id optional
--    role = 'teacher' -> must be linked to a staff row
--    role = 'student' -> must be linked to a student row
--    Accounts are DEACTIVATED (is_active = false), never deleted.
-- =====================================================================

CREATE TABLE user_account (
    user_id                INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    username               VARCHAR(50) NOT NULL,
    email                  VARCHAR(150) NOT NULL,
    password_hash          TEXT NOT NULL,                    -- bcrypt hash, never plain text
    role                   VARCHAR(10) NOT NULL CHECK (role IN ('admin','teacher','student')),
    staff_id               INT UNIQUE REFERENCES staff(staff_id),
    student_id             INT UNIQUE REFERENCES student(student_id),
    is_active              BOOLEAN NOT NULL DEFAULT TRUE,
    must_change_password   BOOLEAN NOT NULL DEFAULT TRUE,
    last_login_at          TIMESTAMPTZ,
    failed_login_attempts  INT NOT NULL DEFAULT 0 CHECK (failed_login_attempts >= 0),
    locked_until           TIMESTAMPTZ,
    password_changed_at    TIMESTAMPTZ,
    created_by             INT REFERENCES user_account(user_id),
    created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    profile_picture        TEXT,
    CONSTRAINT chk_role_link CHECK (
        (role = 'student' AND student_id IS NOT NULL AND staff_id IS NULL) OR
        (role = 'teacher' AND staff_id   IS NOT NULL AND student_id IS NULL) OR
        (role = 'admin'   AND student_id IS NULL)
    )
);
CREATE UNIQUE INDEX uq_user_username_ci ON user_account (lower(username));
CREATE UNIQUE INDEX uq_user_email_ci ON user_account (lower(email));

-- =====================================================================
-- 4. ACADEMIC STRUCTURE
-- =====================================================================

CREATE TABLE darja (                                         -- class / level
    darja_id       INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    department_id  INT NOT NULL REFERENCES department(department_id),
    darja_name     VARCHAR(100) NOT NULL,
    level_order    SMALLINT NOT NULL CHECK (level_order > 0),   -- 1,2,3.. used for promotion
    UNIQUE (department_id, darja_name)
);

CREATE TABLE course (                                        -- COURSE / SUBJECT
    course_id     INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    darja_id      INT NOT NULL REFERENCES darja(darja_id),
    subject_title VARCHAR(150) NOT NULL,
    credit_hours  NUMERIC(4,1) CHECK (credit_hours > 0),
    status        VARCHAR(10) NOT NULL DEFAULT 'Active' CHECK (status IN ('Active','Inactive')),
    UNIQUE (darja_id, subject_title),
    UNIQUE (course_id, darja_id)                              -- lets other tables prove course belongs to darja
);

-- Student -> Darja -> Session history (never overwrite a student's darja)
CREATE TABLE student_enrollment (
    enrollment_id    INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    student_id       INT NOT NULL REFERENCES student(student_id),
    darja_id         INT NOT NULL REFERENCES darja(darja_id),
    session_id       INT NOT NULL REFERENCES academic_session(session_id),
    enrollment_date  DATE NOT NULL DEFAULT CURRENT_DATE,
    promotion_date   DATE,
    status           VARCHAR(12) NOT NULL DEFAULT 'Current'
                     CHECK (status IN ('Current','Completed','Transferred')),
    promotion_status VARCHAR(10) NOT NULL DEFAULT 'Pending'
                     CHECK (promotion_status IN ('Pending','Promoted','Retained','Graduated')),
    remarks          TEXT,
    UNIQUE (student_id, session_id, darja_id)
);
-- a student can have only ONE current enrollment
CREATE UNIQUE INDEX uq_one_current_enrollment ON student_enrollment(student_id) WHERE status = 'Current';
CREATE INDEX idx_enroll_darja_session ON student_enrollment(darja_id, session_id);

-- Which teacher teaches which subject in which darja in which session (history kept)
CREATE TABLE subject_assignment (
    assignment_id  INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    staff_id       INT NOT NULL REFERENCES staff(staff_id),
    course_id      INT NOT NULL,
    darja_id       INT NOT NULL,
    session_id     INT NOT NULL REFERENCES academic_session(session_id),
    assigned_from  DATE NOT NULL DEFAULT CURRENT_DATE,
    assigned_to    DATE,
    is_active      BOOLEAN NOT NULL DEFAULT TRUE,
    FOREIGN KEY (course_id, darja_id) REFERENCES course(course_id, darja_id),
    CHECK (assigned_to IS NULL OR assigned_to >= assigned_from)
);
CREATE UNIQUE INDEX uq_active_assignment
    ON subject_assignment(staff_id, course_id, session_id) WHERE is_active;
CREATE INDEX idx_assignment_staff ON subject_assignment(staff_id);

-- =====================================================================
-- 5. TIMETABLE (weekly template) + CLASS_SESSION (dated occurrence)
--    The database itself blocks teacher / room / darja double-booking.
--    To change a slot: set old row is_active = false, insert a new row (history kept).
-- =====================================================================

CREATE TABLE timetable (
    timetable_id   INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    session_id     INT NOT NULL REFERENCES academic_session(session_id),
    darja_id       INT NOT NULL,
    course_id      INT NOT NULL,
    staff_id       INT NOT NULL REFERENCES staff(staff_id),
    room_id        INT NOT NULL REFERENCES room(room_id),
    day_of_week    SMALLINT NOT NULL CHECK (day_of_week BETWEEN 1 AND 7),   -- 1=Monday ... 7=Sunday
    period_number  SMALLINT NOT NULL CHECK (period_number > 0),
    start_time     TIME NOT NULL,
    end_time       TIME NOT NULL,
    effective_from DATE NOT NULL DEFAULT CURRENT_DATE,
    effective_to   DATE,
    is_active      BOOLEAN NOT NULL DEFAULT TRUE,
    FOREIGN KEY (course_id, darja_id) REFERENCES course(course_id, darja_id),
    CHECK (end_time > start_time),
    CHECK (effective_to IS NULL OR effective_to >= effective_from),
    CONSTRAINT no_teacher_clash EXCLUDE USING gist (
        staff_id WITH =, day_of_week WITH =, session_id WITH =,
        tsrange(DATE '2000-01-01' + start_time, DATE '2000-01-01' + end_time) WITH &&
    ) WHERE (is_active),
    CONSTRAINT no_room_clash EXCLUDE USING gist (
        room_id WITH =, day_of_week WITH =, session_id WITH =,
        tsrange(DATE '2000-01-01' + start_time, DATE '2000-01-01' + end_time) WITH &&
    ) WHERE (is_active),
    CONSTRAINT no_darja_clash EXCLUDE USING gist (
        darja_id WITH =, day_of_week WITH =, session_id WITH =,
        tsrange(DATE '2000-01-01' + start_time, DATE '2000-01-01' + end_time) WITH &&
    ) WHERE (is_active)
);
CREATE INDEX idx_timetable_staff ON timetable(staff_id);
CREATE INDEX idx_timetable_darja ON timetable(darja_id);

CREATE TABLE class_session (
    class_session_id   INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    timetable_id       INT NOT NULL REFERENCES timetable(timetable_id),
    session_date       DATE NOT NULL,
    status             VARCHAR(10) NOT NULL DEFAULT 'Scheduled'
                       CHECK (status IN ('Scheduled','Held','Cancelled')),
    actual_start       TIME,
    actual_end         TIME,
    edit_allowed_until TIMESTAMPTZ,       -- admin-defined period in which teacher may edit attendance
    UNIQUE (timetable_id, session_date),
    CHECK (actual_start IS NULL OR actual_end IS NULL OR actual_end > actual_start)
);
CREATE INDEX idx_class_session_date ON class_session(session_date);

-- =====================================================================
-- 6. STUDENT ATTENDANCE  (always tied to a specific class session)
-- =====================================================================

CREATE TABLE student_attendance (
    attendance_id      BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    student_id         INT NOT NULL REFERENCES student(student_id),
    class_session_id   INT NOT NULL REFERENCES class_session(class_session_id),
    status             VARCHAR(10) NOT NULL CHECK (status IN ('Present','Absent','Late','Leave')),
    marked_by          INT REFERENCES staff(staff_id),          -- NULL when system changed it
    marked_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    is_auto_converted  BOOLEAN NOT NULL DEFAULT FALSE,          -- 3 consecutive Late -> Absent
    original_status    VARCHAR(10) CHECK (original_status IN ('Present','Absent','Late','Leave')),
    conversion_reason  TEXT,
    UNIQUE (student_id, class_session_id),
    CHECK (NOT is_auto_converted OR (conversion_reason IS NOT NULL AND original_status IS NOT NULL))
);
CREATE INDEX idx_att_session ON student_attendance(class_session_id);

-- =====================================================================
-- 7. EXAMINATIONS  (Draft -> Submitted -> Verified -> Published)
-- =====================================================================

CREATE TABLE examination (
    exam_id     INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    exam_title  VARCHAR(150) NOT NULL,
    session_id  INT NOT NULL REFERENCES academic_session(session_id),
    darja_id    INT NOT NULL REFERENCES darja(darja_id),
    exam_type   VARCHAR(10) NOT NULL CHECK (exam_type IN ('Term','Annual')),
    start_date  DATE NOT NULL,
    end_date    DATE NOT NULL,
    status      VARCHAR(12) NOT NULL DEFAULT 'Scheduled'
                CHECK (status IN ('Scheduled','Ongoing','Completed')),
    UNIQUE (session_id, darja_id, exam_title),
    CHECK (end_date >= start_date)
);

-- Admin assigns subjects + teacher to an exam
CREATE TABLE exam_subject (
    exam_subject_id  INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    exam_id          INT NOT NULL REFERENCES examination(exam_id),
    course_id        INT NOT NULL REFERENCES course(course_id),
    staff_id         INT NOT NULL REFERENCES staff(staff_id),   -- teacher who enters marks
    exam_date        DATE,
    total_marks      NUMERIC(6,2) NOT NULL CHECK (total_marks > 0),
    passing_marks    NUMERIC(6,2) NOT NULL DEFAULT 0,
    UNIQUE (exam_id, course_id),
    CHECK (passing_marks >= 0 AND passing_marks <= total_marks)
);

CREATE TABLE exam_result (
    result_id       INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    student_id      INT NOT NULL REFERENCES student(student_id),
    exam_id         INT NOT NULL,
    course_id       INT NOT NULL,
    marks_obtained  NUMERIC(6,2) NOT NULL CHECK (marks_obtained >= 0),
    total_marks     NUMERIC(6,2) NOT NULL CHECK (total_marks > 0),
    grade           VARCHAR(5),
    result_status   VARCHAR(10) NOT NULL DEFAULT 'Draft'
                    CHECK (result_status IN ('Draft','Submitted','Verified','Published')),
    is_published    BOOLEAN NOT NULL DEFAULT FALSE,
    submitted_by    INT REFERENCES staff(staff_id),
    submitted_at    TIMESTAMPTZ,
    verified_by     INT REFERENCES user_account(user_id),       -- admin
    verified_at     TIMESTAMPTZ,
    published_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (student_id, exam_id, course_id),                    -- ONE mark per student/exam/subject
    FOREIGN KEY (exam_id, course_id) REFERENCES exam_subject(exam_id, course_id),
    CHECK (marks_obtained <= total_marks),
    CHECK (is_published = (result_status = 'Published'))
);
CREATE INDEX idx_result_exam    ON exam_result(exam_id);
CREATE INDEX idx_result_student ON exam_result(student_id);

-- =====================================================================
-- 8. FEES  (voucher = amount DUE,  payment = money RECEIVED)
-- =====================================================================

CREATE SEQUENCE fee_voucher_no_seq;
CREATE SEQUENCE fee_receipt_no_seq;

CREATE TABLE fee_structure (
    structure_id   INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    department_id  INT REFERENCES department(department_id),
    darja_id       INT REFERENCES darja(darja_id),
    amount         NUMERIC(12,2) NOT NULL CHECK (amount > 0),
    effective_from DATE NOT NULL,
    effective_to   DATE,
    description    TEXT,
    CHECK (department_id IS NOT NULL OR darja_id IS NOT NULL),
    CHECK (effective_to IS NULL OR effective_to >= effective_from)
);

CREATE TABLE fee_voucher (
    voucher_id         INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    voucher_no         VARCHAR(30) NOT NULL UNIQUE
                       DEFAULT ('FV-' || lpad(nextval('fee_voucher_no_seq')::text, 8, '0')),
    student_id         INT NOT NULL REFERENCES student(student_id),
    structure_id       INT REFERENCES fee_structure(structure_id),
    academic_month     DATE NOT NULL CHECK (EXTRACT(DAY FROM academic_month) = 1),   -- always 1st of month
    monthly_fee_amount NUMERIC(12,2) NOT NULL CHECK (monthly_fee_amount >= 0),
    discount_amount    NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
    net_payable        NUMERIC(12,2) GENERATED ALWAYS AS (monthly_fee_amount - discount_amount) STORED,
    due_date           DATE NOT NULL,
    status             VARCHAR(10) NOT NULL DEFAULT 'Pending'
                       CHECK (status IN ('Pending','Partial','Paid','Cancelled')),
    created_by         INT REFERENCES user_account(user_id),
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (student_id, academic_month),
    CHECK (discount_amount <= monthly_fee_amount)
);
CREATE INDEX idx_voucher_student_status ON fee_voucher(student_id, status);

CREATE TABLE fee_payment (
    payment_id      INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    voucher_id      INT NOT NULL REFERENCES fee_voucher(voucher_id),
    amount_paid     NUMERIC(12,2) NOT NULL CHECK (amount_paid > 0),
    payment_date    DATE NOT NULL DEFAULT CURRENT_DATE,
    payment_method  VARCHAR(20) NOT NULL
                    CHECK (payment_method IN ('Cash','Bank Transfer','Cheque','Online','Mobile Wallet')),
    reference_no    VARCHAR(50),
    receipt_no      VARCHAR(30) NOT NULL UNIQUE
                    DEFAULT ('FR-' || lpad(nextval('fee_receipt_no_seq')::text, 8, '0')),
    received_by     INT NOT NULL REFERENCES user_account(user_id),
    remarks         TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_fee_payment_voucher ON fee_payment(voucher_id);

-- =====================================================================
-- 9. DONATIONS, FUNDRAISING, EXPENSES  (kept as separate records)
-- =====================================================================

CREATE SEQUENCE donation_receipt_no_seq;

CREATE TABLE donor (
    donor_id    INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    donor_name  VARCHAR(150) NOT NULL,
    contact     VARCHAR(50),
    address     TEXT,
    donor_type  VARCHAR(15) NOT NULL DEFAULT 'Individual'
                CHECK (donor_type IN ('Individual','Organization','Anonymous'))
);

CREATE TABLE fundraising (
    fundraising_id  INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    campaign_title  VARCHAR(200) NOT NULL UNIQUE,
    target_amount   NUMERIC(14,2) NOT NULL CHECK (target_amount > 0),
    start_date      DATE NOT NULL,
    end_date        DATE,
    status          VARCHAR(10) NOT NULL DEFAULT 'Planned'
                    CHECK (status IN ('Planned','Active','Completed','Cancelled')),
    description     TEXT,
    CHECK (end_date IS NULL OR end_date >= start_date)
);

CREATE TABLE donation (
    donation_id     INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    donor_id        INT NOT NULL REFERENCES donor(donor_id),
    fundraising_id  INT REFERENCES fundraising(fundraising_id),
    amount          NUMERIC(14,2) NOT NULL CHECK (amount > 0),
    donation_date   DATE NOT NULL DEFAULT CURRENT_DATE,
    payment_method  VARCHAR(20) NOT NULL
                    CHECK (payment_method IN ('Cash','Bank Transfer','Cheque','Online','Mobile Wallet')),
    purpose         VARCHAR(200),
    receipt_no      VARCHAR(30) NOT NULL UNIQUE
                    DEFAULT ('DN-' || lpad(nextval('donation_receipt_no_seq')::text, 8, '0')),
    received_by     INT NOT NULL REFERENCES user_account(user_id),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_donation_donor ON donation(donor_id);

CREATE TABLE expense_category (
    category_id    INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    category_name  VARCHAR(100) NOT NULL UNIQUE,
    description    TEXT
);

CREATE TABLE expense (
    exp_id          INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    expense_date    DATE NOT NULL DEFAULT CURRENT_DATE,
    amount          NUMERIC(14,2) NOT NULL CHECK (amount > 0),
    details         TEXT,
    category_id     INT NOT NULL REFERENCES expense_category(category_id),
    funded_by       VARCHAR(15) NOT NULL DEFAULT 'Other'
                    CHECK (funded_by IN ('Donation','Fundraising','Fee Collection','Other')),
    donation_id     INT REFERENCES donation(donation_id),
    fundraising_id  INT REFERENCES fundraising(fundraising_id),
    recorded_by     INT NOT NULL REFERENCES user_account(user_id),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_expense_date ON expense(expense_date);

-- =====================================================================
-- 10. STAFF ATTENDANCE & PAYROLL  (weak entities of STAFF)
--     salary amount (payroll)  and  salary actually paid (salary_payment) are separate
-- =====================================================================

CREATE SEQUENCE salary_payment_ref_seq;

CREATE TABLE staff_attendance (
    staff_id         INT NOT NULL REFERENCES staff(staff_id),
    attendance_date  DATE NOT NULL,
    check_in         TIME,
    check_out        TIME,
    status           VARCHAR(10) NOT NULL CHECK (status IN ('Present','Absent','Late','Leave')),
    marked_by        INT REFERENCES user_account(user_id),
    PRIMARY KEY (staff_id, attendance_date),
    CHECK (check_in IS NULL OR check_out IS NULL OR check_out > check_in)
);

CREATE TABLE payroll (
    payroll_id        INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    staff_id          INT NOT NULL REFERENCES staff(staff_id),
    pay_month         DATE NOT NULL CHECK (EXTRACT(DAY FROM pay_month) = 1),   -- 1st of month
    basic_salary      NUMERIC(12,2) NOT NULL CHECK (basic_salary >= 0),
    bonus             NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (bonus >= 0),
    deductions        NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (deductions >= 0),
    advance_deduction NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (advance_deduction >= 0),
    net_payable       NUMERIC(12,2) GENERATED ALWAYS AS
                      (basic_salary + bonus - deductions - advance_deduction) STORED,
    status            VARCHAR(15) NOT NULL DEFAULT 'Generated'
                      CHECK (status IN ('Generated','Partially Paid','Paid','Cancelled')),
    generated_by      INT REFERENCES user_account(user_id),
    generated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (staff_id, pay_month),
    CHECK (basic_salary + bonus - deductions - advance_deduction >= 0)
);

CREATE TABLE salary_payment (
    payment_id    INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    payroll_id    INT NOT NULL REFERENCES payroll(payroll_id),
    payment_ref   VARCHAR(30) NOT NULL UNIQUE
                  DEFAULT ('SP-' || lpad(nextval('salary_payment_ref_seq')::text, 8, '0')),
    amount_paid   NUMERIC(12,2) NOT NULL CHECK (amount_paid > 0),
    payment_date  DATE NOT NULL DEFAULT CURRENT_DATE,
    method        VARCHAR(20) NOT NULL
                  CHECK (method IN ('Cash','Bank Transfer','Cheque','Online','Mobile Wallet')),
    paid_by       INT NOT NULL REFERENCES user_account(user_id),
    remarks       TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_salary_payment_payroll ON salary_payment(payroll_id);

-- =====================================================================
-- 11. STUDENT EXIT (KHARIJ) + DOCUMENTS
-- =====================================================================

CREATE TABLE exit_record (
    exit_id            INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    student_id         INT NOT NULL UNIQUE REFERENCES student(student_id),     -- 0 or 1 per student
    exit_date          DATE NOT NULL,
    reason_for_leaving TEXT NOT NULL,
    exit_type          VARCHAR(15) NOT NULL
                       CHECK (exit_type IN ('Graduated','Withdrawn','Discontinued','Transferred Out','Expelled')),
    approved_by        INT REFERENCES user_account(user_id)
);

CREATE TABLE student_document (
    document_id    INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    student_id     INT NOT NULL REFERENCES student(student_id),
    document_type  VARCHAR(50) NOT NULL,                    -- Form-B, Birth Certificate, ...
    file_path      TEXT NOT NULL,
    uploaded_by    INT REFERENCES user_account(user_id),
    uploaded_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_student_document_student ON student_document(student_id);

-- =====================================================================
-- 12. COMPETITIONS  (each judge's marks stored separately)
-- =====================================================================

CREATE TABLE competition (
    competition_id    INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    title             VARCHAR(200) NOT NULL,
    competition_date  DATE NOT NULL,
    level_category    VARCHAR(50),                           -- Qirat, Naat, Hifz, ...
    max_marks         NUMERIC(6,2) NOT NULL CHECK (max_marks > 0),
    scoring_policy    VARCHAR(10) NOT NULL DEFAULT 'Average'
                      CHECK (scoring_policy IN ('Average','Sum','Highest')),
    status            VARCHAR(10) NOT NULL DEFAULT 'Upcoming'
                      CHECK (status IN ('Upcoming','Ongoing','Completed','Published')),
    created_by        INT REFERENCES user_account(user_id)
);

CREATE TABLE competition_criteria (
    criteria_id     INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    competition_id  INT NOT NULL REFERENCES competition(competition_id),
    criteria_name   VARCHAR(100) NOT NULL,
    max_marks       NUMERIC(6,2) NOT NULL CHECK (max_marks > 0),
    UNIQUE (competition_id, criteria_name),
    UNIQUE (criteria_id, competition_id)
);

CREATE TABLE competition_participation (
    participation_id  INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    competition_id    INT NOT NULL REFERENCES competition(competition_id),
    student_id        INT NOT NULL REFERENCES student(student_id),
    group_name        VARCHAR(50),
    position_secured  SMALLINT CHECK (position_secured > 0),
    final_score       NUMERIC(6,2) CHECK (final_score >= 0),
    remarks           TEXT,
    status            VARCHAR(12) NOT NULL DEFAULT 'Registered'
                      CHECK (status IN ('Registered','Evaluated','Published','Withdrawn')),
    UNIQUE (competition_id, student_id),
    UNIQUE (participation_id, competition_id)
);

CREATE TABLE competition_judge (
    judge_assignment_id  INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    competition_id       INT NOT NULL REFERENCES competition(competition_id),
    staff_id             INT NOT NULL REFERENCES staff(staff_id),
    role                 VARCHAR(10) NOT NULL DEFAULT 'Panel' CHECK (role IN ('Head','Panel')),
    assigned_date        DATE NOT NULL DEFAULT CURRENT_DATE,
    UNIQUE (competition_id, staff_id),
    UNIQUE (judge_assignment_id, competition_id)
);

CREATE TABLE competition_evaluation (
    evaluation_id        INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    competition_id       INT NOT NULL,
    judge_assignment_id  INT NOT NULL,
    participation_id     INT NOT NULL,
    criteria_id          INT NOT NULL,
    marks_given          NUMERIC(6,2) NOT NULL CHECK (marks_given >= 0),
    comments             TEXT,
    submitted_at         TIMESTAMPTZ,                        -- NULL = still draft
    FOREIGN KEY (judge_assignment_id, competition_id) REFERENCES competition_judge(judge_assignment_id, competition_id),
    FOREIGN KEY (participation_id,    competition_id) REFERENCES competition_participation(participation_id, competition_id),
    FOREIGN KEY (criteria_id,         competition_id) REFERENCES competition_criteria(criteria_id, competition_id),
    UNIQUE (judge_assignment_id, participation_id, criteria_id)
);

-- =====================================================================
-- 13. ANNOUNCEMENTS, CALENDAR, AUDIT LOG
-- =====================================================================

CREATE TABLE announcement (
    announcement_id  INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    title            VARCHAR(200) NOT NULL,
    content          TEXT NOT NULL,
    published_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    target_audience  VARCHAR(10) NOT NULL DEFAULT 'All'
                     CHECK (target_audience IN ('All','Students','Teachers')),
    expiry_date      DATE,
    created_by       INT NOT NULL REFERENCES user_account(user_id)
);

CREATE TABLE academic_calendar_event (
    event_id     INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    title        VARCHAR(200) NOT NULL,
    description  TEXT,
    start_date   DATE NOT NULL,
    end_date     DATE,
    event_type   VARCHAR(15) NOT NULL DEFAULT 'Event'
                 CHECK (event_type IN ('Holiday','Exam','Competition','Event','Other')),
    session_id   INT REFERENCES academic_session(session_id),
    created_by   INT REFERENCES user_account(user_id),
    CHECK (end_date IS NULL OR end_date >= start_date)
);

CREATE TABLE audit_log (
    log_id        BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    action        VARCHAR(50) NOT NULL,                      -- CREATE, UPDATE, APPROVE, DELETE, LOGIN ...
    entity_type   VARCHAR(50) NOT NULL,
    entity_id     VARCHAR(50),
    performed_by  INT REFERENCES user_account(user_id),
    logged_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    old_value     JSONB,
    new_value     JSONB,
    ip_address    INET
);
CREATE INDEX idx_audit_entity ON audit_log(entity_type, entity_id);
CREATE INDEX idx_audit_time   ON audit_log(logged_at);

-- =====================================================================
-- 14. TRIGGERS  (rules the database enforces by itself)
-- =====================================================================

-- 14.1 Audit log can only be added to, never edited or deleted
CREATE FUNCTION trg_audit_log_immutable() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'audit_log is append-only: % is not allowed', TG_OP;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER audit_log_no_change
    BEFORE UPDATE OR DELETE ON audit_log
    FOR EACH ROW EXECUTE FUNCTION trg_audit_log_immutable();

-- 14.2 Maximum 3 exams per darja per session
CREATE FUNCTION trg_limit_exams() RETURNS trigger AS $$
BEGIN
    IF (SELECT COUNT(*) FROM examination
         WHERE session_id = NEW.session_id AND darja_id = NEW.darja_id
           AND (TG_OP = 'INSERT' OR exam_id <> NEW.exam_id)) >= 3 THEN
        RAISE EXCEPTION 'A darja can have at most 3 exams per academic session';
    END IF;
    RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER exam_limit
    BEFORE INSERT OR UPDATE OF session_id, darja_id ON examination
    FOR EACH ROW EXECUTE FUNCTION trg_limit_exams();

-- 14.3 Fee payment: no overpayment, auto-update voucher status
CREATE FUNCTION trg_fee_payment_check() RETURNS trigger AS $$
DECLARE v_net NUMERIC; v_status TEXT; v_paid NUMERIC;
BEGIN
    SELECT net_payable, status INTO v_net, v_status
      FROM fee_voucher WHERE voucher_id = NEW.voucher_id FOR UPDATE;
    IF v_status = 'Cancelled' THEN
        RAISE EXCEPTION 'Cannot take payment for a cancelled voucher';
    END IF;
    SELECT COALESCE(SUM(amount_paid), 0) INTO v_paid FROM fee_payment
     WHERE voucher_id = NEW.voucher_id
       AND (TG_OP = 'INSERT' OR payment_id <> NEW.payment_id);
    IF v_paid + NEW.amount_paid > v_net THEN
        RAISE EXCEPTION 'Payment exceeds voucher balance (balance = %)', v_net - v_paid;
    END IF;
    RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE FUNCTION refresh_voucher_status(p_voucher_id INT) RETURNS void AS $$
DECLARE v_net NUMERIC; v_status TEXT; v_paid NUMERIC;
BEGIN
    SELECT net_payable, status INTO v_net, v_status FROM fee_voucher WHERE voucher_id = p_voucher_id;
    IF NOT FOUND OR v_status = 'Cancelled' THEN RETURN; END IF;
    SELECT COALESCE(SUM(amount_paid), 0) INTO v_paid FROM fee_payment WHERE voucher_id = p_voucher_id;
    UPDATE fee_voucher
       SET status = CASE WHEN v_paid = 0 THEN 'Pending'
                         WHEN v_paid >= v_net THEN 'Paid'
                         ELSE 'Partial' END
     WHERE voucher_id = p_voucher_id;
END $$ LANGUAGE plpgsql;

CREATE FUNCTION trg_fee_payment_after() RETURNS trigger AS $$
BEGIN
    IF TG_OP <> 'INSERT' THEN PERFORM refresh_voucher_status(OLD.voucher_id); END IF;
    IF TG_OP <> 'DELETE' THEN PERFORM refresh_voucher_status(NEW.voucher_id); END IF;
    RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER fee_payment_before
    BEFORE INSERT OR UPDATE ON fee_payment
    FOR EACH ROW EXECUTE FUNCTION trg_fee_payment_check();
CREATE TRIGGER fee_payment_after
    AFTER INSERT OR UPDATE OR DELETE ON fee_payment
    FOR EACH ROW EXECUTE FUNCTION trg_fee_payment_after();

-- 14.4 Salary payment: same idea
CREATE FUNCTION trg_salary_payment_check() RETURNS trigger AS $$
DECLARE v_net NUMERIC; v_status TEXT; v_paid NUMERIC;
BEGIN
    SELECT net_payable, status INTO v_net, v_status
      FROM payroll WHERE payroll_id = NEW.payroll_id FOR UPDATE;
    IF v_status = 'Cancelled' THEN
        RAISE EXCEPTION 'Cannot pay a cancelled payroll';
    END IF;
    SELECT COALESCE(SUM(amount_paid), 0) INTO v_paid FROM salary_payment
     WHERE payroll_id = NEW.payroll_id
       AND (TG_OP = 'INSERT' OR payment_id <> NEW.payment_id);
    IF v_paid + NEW.amount_paid > v_net THEN
        RAISE EXCEPTION 'Salary payment exceeds payroll balance (balance = %)', v_net - v_paid;
    END IF;
    RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE FUNCTION refresh_payroll_status(p_payroll_id INT) RETURNS void AS $$
DECLARE v_net NUMERIC; v_status TEXT; v_paid NUMERIC;
BEGIN
    SELECT net_payable, status INTO v_net, v_status FROM payroll WHERE payroll_id = p_payroll_id;
    IF NOT FOUND OR v_status = 'Cancelled' THEN RETURN; END IF;
    SELECT COALESCE(SUM(amount_paid), 0) INTO v_paid FROM salary_payment WHERE payroll_id = p_payroll_id;
    UPDATE payroll
       SET status = CASE WHEN v_paid = 0 THEN 'Generated'
                         WHEN v_paid >= v_net THEN 'Paid'
                         ELSE 'Partially Paid' END
     WHERE payroll_id = p_payroll_id;
END $$ LANGUAGE plpgsql;

CREATE FUNCTION trg_salary_payment_after() RETURNS trigger AS $$
BEGIN
    IF TG_OP <> 'INSERT' THEN PERFORM refresh_payroll_status(OLD.payroll_id); END IF;
    IF TG_OP <> 'DELETE' THEN PERFORM refresh_payroll_status(NEW.payroll_id); END IF;
    RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER salary_payment_before
    BEFORE INSERT OR UPDATE ON salary_payment
    FOR EACH ROW EXECUTE FUNCTION trg_salary_payment_check();
CREATE TRIGGER salary_payment_after
    AFTER INSERT OR UPDATE OR DELETE ON salary_payment
    FOR EACH ROW EXECUTE FUNCTION trg_salary_payment_after();

-- 14.5 A judge cannot give more marks than the criteria maximum
CREATE FUNCTION trg_eval_marks_check() RETURNS trigger AS $$
DECLARE v_max NUMERIC;
BEGIN
    SELECT max_marks INTO v_max FROM competition_criteria WHERE criteria_id = NEW.criteria_id;
    IF NEW.marks_given > v_max THEN
        RAISE EXCEPTION 'marks_given (%) is more than the criteria maximum (%)', NEW.marks_given, v_max;
    END IF;
    RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER eval_marks_check
    BEFORE INSERT OR UPDATE ON competition_evaluation
    FOR EACH ROW EXECUTE FUNCTION trg_eval_marks_check();

-- =====================================================================
-- 15. VIEWS  (ready-made answers for reports and dashboard)
-- =====================================================================

-- Fee: due, paid, outstanding per voucher
CREATE VIEW v_fee_voucher_balance AS
SELECT v.voucher_id, v.voucher_no, v.student_id, v.academic_month, v.due_date,
       v.net_payable,
       COALESCE(SUM(p.amount_paid), 0)                    AS total_paid,
       v.net_payable - COALESCE(SUM(p.amount_paid), 0)    AS outstanding,
       v.status
  FROM fee_voucher v
  LEFT JOIN fee_payment p ON p.voucher_id = v.voucher_id
 GROUP BY v.voucher_id;

-- Payroll: net, paid, remaining
CREATE VIEW v_payroll_balance AS
SELECT r.payroll_id, r.staff_id, r.pay_month, r.net_payable,
       COALESCE(SUM(p.amount_paid), 0)                    AS total_paid,
       r.net_payable - COALESCE(SUM(p.amount_paid), 0)    AS remaining_balance,
       r.status
  FROM payroll r
  LEFT JOIN salary_payment p ON p.payroll_id = r.payroll_id
 GROUP BY r.payroll_id;

-- Attendance per student per subject (only classes that were actually Held)
-- attendance_percentage = (Present + Late) / total marked classes * 100
CREATE VIEW v_student_course_attendance AS
SELECT a.student_id, t.course_id,
       COUNT(*)                                            AS total_classes,
       COUNT(*) FILTER (WHERE a.status = 'Present')        AS present,
       COUNT(*) FILTER (WHERE a.status = 'Late')           AS late,
       COUNT(*) FILTER (WHERE a.status = 'Absent')         AS absent,
       COUNT(*) FILTER (WHERE a.status = 'Leave')          AS on_leave,
       ROUND(100.0 * COUNT(*) FILTER (WHERE a.status IN ('Present','Late')) / COUNT(*), 2)
                                                           AS attendance_percentage
  FROM student_attendance a
  JOIN class_session cs ON cs.class_session_id = a.class_session_id AND cs.status = 'Held'
  JOIN timetable t      ON t.timetable_id = cs.timetable_id
 GROUP BY a.student_id, t.course_id;

-- Fundraising progress (collected amount is calculated, not stored twice)
CREATE VIEW v_fundraising_progress AS
SELECT f.fundraising_id, f.campaign_title, f.target_amount,
       COALESCE(SUM(d.amount), 0)                          AS collected_amount,
       ROUND(100.0 * COALESCE(SUM(d.amount), 0) / f.target_amount, 2) AS percent_collected,
       f.status
  FROM fundraising f
  LEFT JOIN donation d ON d.fundraising_id = f.fundraising_id
 GROUP BY f.fundraising_id;

-- Money ledger: every IN and OUT with its source.  Fund balance = SUM(IN) - SUM(OUT)
CREATE VIEW v_fund_ledger AS
SELECT payment_date AS txn_date, 'IN'  AS direction, 'Fee payment'    AS txn_type,
       amount_paid  AS amount, 'fee_payment'    AS source_table, payment_id  AS source_id FROM fee_payment
UNION ALL
SELECT donation_date, 'IN',  'Donation',       amount,      'donation',       donation_id FROM donation
UNION ALL
SELECT expense_date,  'OUT', 'Expense',        amount,      'expense',        exp_id      FROM expense
UNION ALL
SELECT payment_date,  'OUT', 'Salary payment', amount_paid, 'salary_payment', payment_id  FROM salary_payment;

COMMIT;

-- ---------------------------------------------------------------------
-- CHECK AFTER RUNNING (should return 38):
-- SELECT COUNT(*) FROM information_schema.tables
--  WHERE table_schema='public' AND table_type='BASE TABLE';
-- ---------------------------------------------------------------------
