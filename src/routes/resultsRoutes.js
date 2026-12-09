import { Router } from 'express';
import {
  examOverview,
  paperSheet,
  verifyPaper,
  publishPaper,
  sendBackPaper,
  correctPublished,
} from '../controller/resultsController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin can verify, publish or correct results
router.use(authenticate, authorize('admin'));

router.get('/exams/:examId', examOverview);
router.get('/exams/:examId/subjects/:courseId', paperSheet);
router.post('/exams/:examId/subjects/:courseId/verify', verifyPaper);
router.post('/exams/:examId/subjects/:courseId/send-back', sendBackPaper);
router.post('/exams/:examId/subjects/:courseId/publish', publishPaper);
router.patch('/exams/:examId/subjects/:courseId/students/:studentId/correct', correctPublished);

export default router;