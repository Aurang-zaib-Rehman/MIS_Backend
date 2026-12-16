// Backward-compatible barrel re-exporting formatCompetition and all Competition handlers.
export { formatCompetition } from './competition/competitionHelpers.js';
export {
  createCompetition,
  listCompetitions,
  getCompetition,
  updateCompetition,
  startCompetition,
} from './competition/competitionCrudController.js';
export {
  addCriteria,
  updateCriteria,
  deleteCriteria,
} from './competition/competitionCriteriaController.js';
export {
  addJudge,
  removeJudge,
  addParticipants,
  withdrawParticipant,
} from './competition/competitionRosterController.js';
