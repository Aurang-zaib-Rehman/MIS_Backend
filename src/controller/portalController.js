// Backward-compatible barrel re-exporting all Teacher and Student portal handlers.
export {
  teacherProfile,
  teacherSubjects,
  teacherTimetable,
  teacherSubjectStudents,
  teacherAttendance,
  teacherSalary,
} from './portal/teacherPortalController.js';
export {
  studentProfile,
  studentSubjects,
  studentTimetable,
  studentAttendance,
} from './portal/studentAcademicPortalController.js';
export {
  studentResults,
  studentFees,
  studentCompetitions,
} from './portal/studentRecordsPortalController.js';
