import { Router } from 'express';
import { myAnnouncements } from '../controller/announcementController.js';
import { teacherDashboard, studentDashboard } from '../controller/portalDashboardController.js';
import {
  teacherProfile,
  teacherSubjects,
  teacherTimetable,
  teacherSubjectStudents,
  teacherAttendance,
  teacherSalary,
  studentProfile,
  studentSubjects,
  studentTimetable,
  studentAttendance,
  studentResults,
  studentFees,
  studentCompetitions,
} from '../controller/portalController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

router.use(authenticate);

// Teacher portal (only the teacher's own data)
router.get('/teacher/profile', authorize('teacher'), teacherProfile);
router.get('/teacher/dashboard', authorize('teacher'), teacherDashboard);
router.get('/teacher/subjects', authorize('teacher'), teacherSubjects);
router.get('/teacher/timetable', authorize('teacher'), teacherTimetable);
router.get('/teacher/subjects/:courseId/students', authorize('teacher'), teacherSubjectStudents);
router.get('/teacher/attendance', authorize('teacher'), teacherAttendance);
router.get('/teacher/salary', authorize('teacher'), teacherSalary);
router.get('/teacher/announcements', authorize('teacher'), myAnnouncements);

// Student portal (only the student's own data)
router.get('/student/profile', authorize('student'), studentProfile);
router.get('/student/dashboard', authorize('student'), studentDashboard);
router.get('/student/subjects', authorize('student'), studentSubjects);
router.get('/student/timetable', authorize('student'), studentTimetable);
router.get('/student/attendance', authorize('student'), studentAttendance);
router.get('/student/results', authorize('student'), studentResults);
router.get('/student/fees', authorize('student'), studentFees);
router.get('/student/competitions', authorize('student'), studentCompetitions);
router.get('/student/announcements', authorize('student'), myAnnouncements);

export default router;