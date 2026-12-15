import { Router } from 'express';
import { login, me, changePassword, updateProfilePicture } from '../controller/authcontroller.js';
import { authenticate } from '../middleware/auth.js';

const router = Router();

router.post('/login', login);
router.get('/me', authenticate, me);
router.post('/change-password', authenticate, changePassword);
router.patch('/profile-picture', authenticate, updateProfilePicture);

export default router;