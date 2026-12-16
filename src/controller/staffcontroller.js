// Backward-compatible barrel re-exporting all Staff domain route handlers.
export {
  createStaff,
  listStaff,
  getStaff,
  updateStaff,
} from './staff/staffCrudController.js';
export {
  setStaffStatus,
  createStaffAccount,
} from './staff/staffLifecycleController.js';
