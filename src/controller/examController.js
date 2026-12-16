// Backward-compatible barrel re-exporting all Examination handlers.
export {
  createExam,
  listExams,
  getExam,
  updateExam,
  changeExamStatus,
} from './exam/examCrudController.js';
export {
  addExamSubject,
  updateExamSubject,
  removeExamSubject,
} from './exam/examSubjectController.js';
