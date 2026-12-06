import { Router } from 'express';
import {
  createSlot,
  listSlots,
  changeSlot,
  deactivateSlot,
} from '../controller/timetableController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin can use anything in this file
router.use(authenticate, authorize('admin'));

router.post('/', createSlot);
router.get('/', listSlots);
router.patch('/:id/change', changeSlot);
router.patch('/:id/deactivate', deactivateSlot);

export default router;