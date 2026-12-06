import { Router } from 'express';
import {
  createCourse,
  listCourses,
  updateCourse,
  setCourseStatus,
} from '../controller/coursecontroller.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

router.use(authenticate); // any logged-in user can read

router.get('/', listCourses);
router.post('/', authorize('admin'), createCourse);
router.put('/:id', authorize('admin'), updateCourse);
router.patch('/:id/status', authorize('admin'), setCourseStatus);

export default router;