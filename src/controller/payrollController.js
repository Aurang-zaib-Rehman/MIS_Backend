// Backward-compatible barrel re-exporting Payroll formatters and route handlers.
export { formatPayroll, formatSalaryPayment } from './payroll/payrollHelpers.js';
export {
  generatePayroll,
  listPayroll,
  getPayroll,
} from './payroll/payrollGenerationController.js';
export {
  adjustPayroll,
  cancelPayroll,
  paySalary,
} from './payroll/payrollActionController.js';
