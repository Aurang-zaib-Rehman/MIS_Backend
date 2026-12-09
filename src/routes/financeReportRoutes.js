import { Router } from 'express';
import { summary, monthly } from '../controller/financeReportController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin can see finance reports
router.use(authenticate, authorize('admin'));

router.get('/summary', summary);
router.get('/monthly', monthly);

export default router;