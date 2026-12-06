import { Router } from 'express';
import {
  createDepartment,
  listDepartments,
  updateDepartment,
} from '../controller/departmentcontroller.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

router.use(authenticate); // any logged-in user can read

router.get('/', listDepartments);
router.post('/', authorize('admin'), createDepartment);
router.put('/:id', authorize('admin'), updateDepartment);

export default router;