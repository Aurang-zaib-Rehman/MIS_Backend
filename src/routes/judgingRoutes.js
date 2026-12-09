import { Router } from 'express';
import { myCompetitions, judgingSheet, giveMarks } from '../controller/judgingController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only teachers (and only the judges of a competition can use the data)
router.use(authenticate, authorize('teacher'));

router.get('/my-competitions', myCompetitions);
router.get('/competitions/:id', judgingSheet);
router.put('/competitions/:id/participants/:participationId', giveMarks);

export default router;