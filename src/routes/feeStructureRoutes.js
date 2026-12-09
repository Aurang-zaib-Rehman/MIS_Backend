import { Router } from 'express';
import { createStructure, listStructures, endStructure } from '../controller/feeStructureController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin can manage fees
router.use(authenticate, authorize('admin'));

router.post('/', createStructure);
router.get('/', listStructures);
router.patch('/:id/end', endStructure);

export default router;