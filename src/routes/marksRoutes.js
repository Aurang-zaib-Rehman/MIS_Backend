import { Router } from 'express';
import { myExams, getSheet, saveMarks, submitMarks } from '../controller/marksController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Teachers enter marks only for their own exam subjects
router.use(authenticate, authorize('teacher'));

router.get('/my-exams', myExams);
router.get('/exams/:examId/subjects/:courseId', getSheet);
router.put('/exams/:examId/subjects/:courseId', saveMarks);
router.post('/exams/:examId/subjects/:courseId/submit', submitMarks);

export default router;