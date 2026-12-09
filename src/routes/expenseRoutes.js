import { Router } from 'express';
import {
  createCategory,
  listCategories,
  updateCategory,
  createExpense,
  listExpenses,
  getExpense,
} from '../controller/expenseController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin manages expenses
router.use(authenticate, authorize('admin'));

// Categories (these must stay above the /:id routes)
router.post('/categories', createCategory);
router.get('/categories', listCategories);
router.put('/categories/:id', updateCategory);

router.post('/', createExpense);
router.get('/', listExpenses);
router.get('/:id', getExpense);

export default router;