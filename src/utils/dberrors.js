// Turns ugly PostgreSQL errors into clear messages for the user.

const UNIQUE_MESSAGES = {
    staff_cnic_key: 'A staff member with this CNIC already exists',
    uq_user_username_ci: 'This username is already taken',
    uq_user_email_ci: 'An account with this email already exists',
    user_account_staff_id_key: 'This staff member already has a login account',
    user_account_student_id_key: 'This student already has a login account',
    department_department_name_key: 'A department with this name already exists',
    academic_session_session_name_key: 'A session with this name already exists',
    uq_one_active_session: 'Another session is already Active',
    darja_department_id_darja_name_key: 'This department already has a darja with this name',
    course_darja_id_subject_title_key: 'This darja already has a subject with this title',
    room_room_name_key: 'A room with this name already exists in this block.',
    uq_room_name_building: 'A room with this name already exists in this block.',
    student_admission_no_key: 'A student with this admission number already exists',
    student_cnic_form_b_key: 'A student with this CNIC / Form-B already exists',
    student_enrollment_student_id_session_id_darja_id_key: 'This student already has an enrollment record in this darja for this session',
    uq_one_current_enrollment: 'This student already has a Current enrollment',
    examination_session_id_darja_id_exam_title_key: 'This darja already has an exam with this title in this session',
    exam_subject_exam_id_course_id_key: 'This subject is already in this exam',
    fee_voucher_student_id_academic_month_key: 'This student already has a voucher for this month',
    fundraising_campaign_title_key: 'A campaign with this title already exists',
    expense_category_category_name_key: 'An expense category with this name already exists',
};

const CLASH_MESSAGES = {
    no_teacher_clash: 'Clash: this teacher already has another class at that time',
    no_room_clash: 'Clash: this room is already used by another class at that time',
    no_darja_clash: 'Clash: this darja already has another class at that time',
};
export function mapDbError(err) {
    if (!err || typeof err.code !== 'string') return null;

    switch (err.code) {
        case '23505': // duplicate value
            return {
                status: 409,
                message: UNIQUE_MESSAGES[err.constraint] || 'This record already exists (duplicate value)',
            };
        case '23P01': // time clash (teacher / room / darja)
            return { status: 409, message: CLASH_MESSAGES[err.constraint] || 'This time slot clashes with another slot' };
        case '23503': // foreign key
            return { status: 409, message: 'Related record not found, or this record is still in use' };
        case '23514': // check rule
            return { status: 400, message: `Value rejected by a database rule (${err.constraint})` };
        case '23502': // NOT NULL
            return { status: 400, message: `Required value missing: ${err.column}` };
        case '22P02': // wrong format
        case '22007':
        case '22003':
            return { status: 400, message: 'Invalid value format' };
        case 'P0001': // our own trigger messages, e.g. "Payment exceeds voucher balance"
            return { status: 400, message: err.message };
        default:
            return null;
    }
}