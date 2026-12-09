import { Router } from 'express';
import { createDonor, listDonors, getDonor, updateDonor } from '../controller/donorController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin manages donors
router.use(authenticate, authorize('admin'));

router.post('/', createDonor);
router.get('/', listDonors);
router.get('/:id', getDonor);
router.put('/:id', updateDonor);

export default router;