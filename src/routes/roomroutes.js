import { Router } from 'express';
import { createRoom, listRooms, updateRoom } from '../controller/roomcontroller.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

router.use(authenticate); // any logged-in user can read

router.get('/', listRooms);
router.post('/', authorize('admin'), createRoom);
router.put('/:id', authorize('admin'), updateRoom);

export default router;