import { Router } from 'express';
import {
  myClasses,
  getRoster,
  markAttendance,
  setEditWindow,
} from '../controller/attendanceController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

router.use(authenticate);

router.get('/my-classes', authorize('teacher'), myClasses);
router.get('/sessions/:id', authorize('admin', 'teacher'), getRoster);
router.put('/sessions/:id', authorize('admin', 'teacher'), markAttendance);
router.patch('/sessions/:id/edit-window', authorize('admin'), setEditWindow);

export default router;