import { Router } from 'express';
import {
  generateSessions,
  listSessions,
  getSession,
  cancelSession,
} from '../controller/classSessionController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin can use anything in this file (teachers get their own routes in the next step)
router.use(authenticate, authorize('admin'));

router.post('/generate', generateSessions);
router.get('/', listSessions);
router.get('/:id', getSession);
router.patch('/:id/cancel', cancelSession);

export default router;