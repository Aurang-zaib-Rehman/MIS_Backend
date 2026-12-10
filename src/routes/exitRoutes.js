import { Router } from 'express';
import { createExit, listExits, getExit } from '../controller/exitController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin handles exit recordsss
router.use(authenticate, authorize('admin'));

router.post('/', createExit);
router.get('/', listExits);
router.get('/:id', getExit);

export default router;