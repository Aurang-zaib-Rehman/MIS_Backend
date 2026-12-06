import { Router } from 'express';
import {
  createEnrollment,
  listEnrollments,
  transferEnrollment,
} from '../controller/enrollmentController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin can use anything in this file
router.use(authenticate, authorize('admin'));

router.post('/', createEnrollment);
router.get('/', listEnrollments);
router.patch('/:id/transfer', transferEnrollment);

export default router;