import { Router } from 'express';
import {
  studentAttendanceReport,
  resultsReport,
  payrollReport,
  donationsReport,
  expensesReport,
} from '../controller/reportController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin can print reports
router.use(authenticate, authorize('admin'));

router.get('/student-attendance', studentAttendanceReport);
router.get('/results', resultsReport);
router.get('/payroll', payrollReport);
router.get('/donations', donationsReport);
router.get('/expenses', expensesReport);

export default router;