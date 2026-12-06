import { Router } from 'express';
import {
  createStaff,
  listStaff,
  getStaff,
  updateStaff,
  setStaffStatus,
  createStaffAccount,
} from '../controller/staffcontroller.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin can use anything in this file
router.use(authenticate, authorize('admin'));

router.post('/', createStaff);
router.get('/', listStaff);
router.get('/:id', getStaff);
router.put('/:id', updateStaff);
router.patch('/:id/status', setStaffStatus);
router.post('/:id/account', createStaffAccount);

export default router;