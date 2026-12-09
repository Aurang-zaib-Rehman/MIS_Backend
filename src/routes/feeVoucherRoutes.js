import { Router } from 'express';
import {
  generateVouchers,
  listVouchers,
  getVoucher,
  setDiscount,
  cancelVoucher,
} from '../controller/feeVoucherController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin can use anything in this file
router.use(authenticate, authorize('admin'));

router.post('/generate', generateVouchers);
router.get('/', listVouchers);
router.get('/:id', getVoucher);
router.patch('/:id/discount', setDiscount);
router.patch('/:id/cancel', cancelVoucher);

export default router;