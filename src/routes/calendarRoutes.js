import { Router } from 'express';
import { createEvent, listEvents, getEvent, updateEvent, deleteEvent } from '../controller/calendarController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Everybody who is logged in can look at the calendar
router.get('/', authenticate, listEvents);
router.get('/:id', authenticate, getEvent);

// Only an admin changes it
router.post('/', authenticate, authorize('admin'), createEvent);
router.put('/:id', authenticate, authorize('admin'), updateEvent);
router.delete('/:id', authenticate, authorize('admin'), deleteEvent);

export default router;