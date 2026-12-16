import { isValidDate, isMarks } from '../../utils/helper.js';
import { safeRollback } from '../../utils/dbTransaction.js';

export const STATUSES = ['Upcoming', 'Ongoing', 'Completed', 'Published'];
export const POLICIES = ['Average', 'Sum', 'Highest'];
export const ROLES = ['Head', 'Panel'];

export const isCompetitionMarks = (a) => isMarks(a) && a > 0 && a <= 99999;

export const SELECT_C = `
  SELECT c.competition_id, c.title, c.competition_date, c.level_category, c.max_marks, c.scoring_policy, c.status,
         COALESCE((SELECT SUM(k.max_marks) FROM competition_criteria k WHERE k.competition_id = c.competition_id), 0) AS criteria_total,
         (SELECT COUNT(*)::int FROM competition_judge j WHERE j.competition_id = c.competition_id) AS judges_count,
         (SELECT COUNT(*)::int FROM competition_participation p WHERE p.competition_id = c.competition_id AND p.status <> 'Withdrawn') AS participants_count
    FROM competition c`;

export const CRITERIA_SQL =
  'SELECT criteria_id, criteria_name, max_marks FROM competition_criteria WHERE competition_id = $1 ORDER BY criteria_id';

export const JUDGES_SQL = `SELECT j.judge_assignment_id, j.role, j.assigned_date, s.staff_id, s.full_name, s.designation
                      FROM competition_judge j JOIN staff s ON s.staff_id = j.staff_id WHERE j.competition_id = $1 ORDER BY j.role, s.full_name`;

export const PARTICIPANTS_SQL = `SELECT p.participation_id, p.group_name, p.status, p.final_score, p.position_secured, p.remarks, s.student_id, s.admission_no, s.full_name
                            FROM competition_participation p JOIN student s ON s.student_id = p.student_id
                           WHERE p.competition_id = $1 ORDER BY s.admission_no`;

export const formatCompetition = (r) => ({
  id: r.competition_id,
  title: r.title,
  date: r.competition_date,
  levelCategory: r.level_category,
  maxMarks: Number(r.max_marks),
  scoringPolicy: r.scoring_policy,
  status: r.status,
  criteriaTotal: Number(r.criteria_total),
  judgesCount: r.judges_count,
  participantsCount: r.participants_count,
});

export const formatCriteria = (r) => ({
  id: r.criteria_id,
  criteriaName: r.criteria_name,
  maxMarks: Number(r.max_marks),
});

export const formatJudge = (r) => ({
  id: r.judge_assignment_id,
  role: r.role,
  assignedDate: r.assigned_date,
  staff: { id: r.staff_id, fullName: r.full_name, designation: r.designation },
});

export const formatParticipant = (r) => ({
  id: r.participation_id,
  student: { id: r.student_id, admissionNo: r.admission_no, fullName: r.full_name },
  groupName: r.group_name,
  status: r.status,
  finalScore: r.final_score === null ? null : Number(r.final_score),
  position: r.position_secured,
  remarks: r.remarks,
});

// Locks the competition row and returns it, or sends 404 and returns null.
export async function lockCompetition(client, res, id) {
  const r = await client.query('SELECT * FROM competition WHERE competition_id = $1 FOR UPDATE', [id]);
  if (!r.rows[0]) {
    await safeRollback(client);
    res.status(404).json({ status: 'error', message: 'Competition not found' });
    return null;
  }
  return r.rows[0];
}

export function readFields(b, { required }) {
  const errors = [];
  const v = {};
  if (b.title !== undefined || required) {
    if (typeof b.title !== 'string' || b.title.trim().length < 3 || b.title.trim().length > 200) {
      errors.push('title is required (3 to 200 characters)');
    } else v.title = b.title.trim();
  }
  if (b.competitionDate !== undefined || required) {
    if (!isValidDate(b.competitionDate)) errors.push('competitionDate must be a real date like 2027-01-15');
    else v.competition_date = b.competitionDate;
  }
  if (b.maxMarks !== undefined || required) {
    if (!isCompetitionMarks(b.maxMarks)) errors.push('maxMarks must be a number above 0 (up to 2 decimals)');
    else v.max_marks = b.maxMarks;
  }
  if (b.scoringPolicy !== undefined) {
    if (!POLICIES.includes(b.scoringPolicy)) errors.push(`scoringPolicy must be one of: ${POLICIES.join(', ')}`);
    else v.scoring_policy = b.scoringPolicy;
  }
  if (b.levelCategory !== undefined) {
    if (b.levelCategory === null || b.levelCategory === '') v.level_category = null;
    else if (typeof b.levelCategory !== 'string' || b.levelCategory.trim().length > 50) {
      errors.push('levelCategory must be text up to 50 characters');
    } else v.level_category = b.levelCategory.trim();
  }
  return { errors, v };
}
