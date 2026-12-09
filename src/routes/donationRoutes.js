import { Router } from 'express';
import { receiveDonation, listDonations, getDonation } from '../controller/donationController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin takes and sees donations
router.use(authenticate, authorize('admin'));

router.post('/', receiveDonation);
router.get('/', listDonations);
router.get('/:id', getDonation);

export default router;