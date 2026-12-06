import { Router } from 'express';
import { setUserActive, resetUserPassword } from '../controller/usercontroller.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin can use anything in this file
router.use(authenticate, authorize('admin'));

router.patch('/:id/active', setUserActive);
router.post('/:id/reset-password', resetUserPassword);

export default router;