import { Router } from 'express';
import {
  createExam,
  listExams,
  getExam,
  updateExam,
  changeExamStatus,
  addExamSubject,
  updateExamSubject,
  removeExamSubject,
} from '../controller/examController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin can set up exams (teachers enter marks in the next step)
router.use(authenticate, authorize('admin'));

router.post('/', createExam);
router.get('/', listExams);
router.get('/:id', getExam);
router.put('/:id', updateExam);
router.patch('/:id/status', changeExamStatus);
router.post('/:id/subjects', addExamSubject);
router.put('/:id/subjects/:courseId', updateExamSubject);
router.delete('/:id/subjects/:courseId', removeExamSubject);

export default router;