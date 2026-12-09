import { Router } from 'express';
import { receivePayment, listPayments, getPayment } from '../controller/feePaymentController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin can take and see payments
router.use(authenticate, authorize('admin'));

router.post('/', receivePayment);
router.get('/', listPayments);
router.get('/:id', getPayment);

export default router;