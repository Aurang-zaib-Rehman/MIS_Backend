import { Router } from 'express';
import {
  createAssignment,
  listAssignments,
  endAssignment,
} from '../controller/assignmentController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin can use anything in this file
router.use(authenticate, authorize('admin'));

router.post('/', createAssignment);
router.get('/', listAssignments);
router.patch('/:id/end', endAssignment);

export default router;