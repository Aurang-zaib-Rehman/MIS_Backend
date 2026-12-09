import { Router } from 'express';
import {
  completeCompetition,
  reopenCompetition,
  competitionResults,
  publishCompetition,
} from '../controller/competitionResultsController.js';
import {
  createCompetition,
  listCompetitions,
  getCompetition,
  updateCompetition,
  addCriteria,
  updateCriteria,
  deleteCriteria,
  addJudge,
  removeJudge,
  addParticipants,
  withdrawParticipant,
  startCompetition,
} from '../controller/competitionController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin sets up competitions
router.use(authenticate, authorize('admin'));

router.post('/', createCompetition);
router.get('/', listCompetitions);
router.get('/:id', getCompetition);
router.put('/:id', updateCompetition);
router.patch('/:id/start', startCompetition);
router.patch('/:id/complete', completeCompetition);
router.patch('/:id/reopen', reopenCompetition);
router.get('/:id/results', competitionResults);
router.patch('/:id/publish', publishCompetition);

router.post('/:id/criteria', addCriteria);
router.put('/:id/criteria/:criteriaId', updateCriteria);
router.delete('/:id/criteria/:criteriaId', deleteCriteria);

router.post('/:id/judges', addJudge);
router.delete('/:id/judges/:judgeId', removeJudge);

router.post('/:id/participants', addParticipants);
router.patch('/:id/participants/:participationId/withdraw', withdrawParticipant);

export default router;