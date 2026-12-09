import { Router } from 'express';
import { dues, defaulters, collection } from '../controller/feeReportController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin can see fee reports
router.use(authenticate, authorize('admin'));

router.get('/dues', dues);
router.get('/defaulters', defaulters);
router.get('/collection', collection);

export default router;