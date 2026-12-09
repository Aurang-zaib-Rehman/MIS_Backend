import { Router } from 'express';
import { markDay, listDay, summary } from '../controller/staffAttendanceController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin marks and sees staff attendance
router.use(authenticate, authorize('admin'));

router.put('/day', markDay);
router.get('/summary', summary);
router.get('/', listDay);

export default router;