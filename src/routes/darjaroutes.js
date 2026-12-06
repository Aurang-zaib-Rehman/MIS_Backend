import { Router } from 'express';
import { createDarja, listDarjas, updateDarja } from '../controller/darjacontroller.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

router.use(authenticate); // any logged-in user can read

router.get('/', listDarjas);
router.post('/', authorize('admin'), createDarja);
router.put('/:id', authorize('admin'), updateDarja);

export default router;