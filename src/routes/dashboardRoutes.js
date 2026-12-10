import { Router } from 'express';
import { adminDashboard } from '../controller/dashboardController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin can see the dashboard
router.use(authenticate, authorize('admin'));

router.get('/', adminDashboard);

export default router;