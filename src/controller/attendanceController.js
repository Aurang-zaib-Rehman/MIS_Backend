// Backward-compatible barrel re-exporting all Class Attendance handlers.
export { myClasses, getRoster } from './attendance/attendanceReadController.js';
export { markAttendance, setEditWindow } from './attendance/attendanceWriteController.js';
