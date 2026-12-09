import { Router } from 'express';
import {
  generatePayroll,
  listPayroll,
  getPayroll,
  adjustPayroll,
  cancelPayroll,
  paySalary,
} from '../controller/payrollController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin can manage payroll
router.use(authenticate, authorize('admin'));

router.post('/generate', generatePayroll);
router.get('/', listPayroll);
router.get('/:id', getPayroll);
router.patch('/:id/adjust', adjustPayroll);
router.patch('/:id/cancel', cancelPayroll);
router.post('/:id/pay', paySalary);

export default router;