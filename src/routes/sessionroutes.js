import { Router } from 'express';
import {
  createSession,
  listSessions,
  getActiveSession,
  activateSession,
  closeSession,
} from '../controller/sessioncontroller.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

router.use(authenticate); // any logged-in user can read

router.get('/', listSessions);
router.get('/active', getActiveSession); // keep this above '/:id' routes
router.post('/', authorize('admin'), createSession);
router.patch('/:id/activate', authorize('admin'), activateSession);
router.patch('/:id/close', authorize('admin'), closeSession);

export default router;