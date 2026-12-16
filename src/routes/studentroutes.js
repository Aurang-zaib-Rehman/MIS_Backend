import { Router } from 'express';

import {
  createStudent,
  listStudents,
  getStudent,
  updateStudent,
  setStudentStatus,
  createStudentAccount,
  updateStudentGuardian,
  changeStudentGuardian,
  listStudentDocuments,
  uploadStudentDocument,
} from '../controller/studentcontroller.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin can use anything in this file
router.use(authenticate, authorize('admin'));

router.post('/', createStudent);
router.get('/', listStudents);
router.get('/:id', getStudent);
router.put('/:id', updateStudent);
router.patch('/:id/status', setStudentStatus);
router.post('/:id/account', createStudentAccount);
router.put('/:id/guardian', updateStudentGuardian);
router.post('/:id/change-guardian', changeStudentGuardian);
router.get('/:id/documents', listStudentDocuments);
router.post('/:id/documents', uploadStudentDocument);

export default router;