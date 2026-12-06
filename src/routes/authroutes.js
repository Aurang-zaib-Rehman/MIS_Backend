import { Router } from 'express';
import { login, me, changePassword } from '../controller/authcontroller.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

router.post('/login', login);
router.get('/me', authenticate, me);
router.post('/change-password', authenticate, changePassword);

// TEMPORARY test route: only an admin can open it. We delete it in a later step.
router.get('/admin-test', authenticate, authorize('admin'), (req, res) => {
  res.json({ status: 'success', message: `Hello admin "${req.user.username}", role check works` });
});

export default router;