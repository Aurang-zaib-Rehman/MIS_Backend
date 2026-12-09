import { Router } from 'express';
import { candidates, applyPromotions } from '../controller/promotionController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin can promote students
router.use(authenticate, authorize('admin'));

router.get('/candidates', candidates);
router.post('/apply', applyPromotions);

export default router;