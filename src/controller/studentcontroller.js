// Backward-compatible barrel re-exporting all Student domain route handlers.
export { createStudent } from './student/studentAdmissionController.js';
export {
  listStudents,
  getStudent,
  updateStudent,
  setStudentStatus,
} from './student/studentCrudController.js';
export { createStudentAccount } from './student/studentAccountController.js';
export {
  updateStudentGuardian,
  changeStudentGuardian,
} from './student/studentGuardianController.js';
export {
  listStudentDocuments,
  uploadStudentDocument,
} from './student/studentDocumentController.js';
