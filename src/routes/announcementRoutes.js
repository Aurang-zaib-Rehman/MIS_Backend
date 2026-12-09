import { Router } from 'express';
import {
  createAnnouncement,
  listAnnouncements,
  getAnnouncement,
  updateAnnouncement,
  expireAnnouncement,
} from '../controller/announcementController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin manages announcements. Students and teachers read them from /api/portal.
router.use(authenticate, authorize('admin'));

router.post('/', createAnnouncement);
router.get('/', listAnnouncements);
router.get('/:id', getAnnouncement);
router.put('/:id', updateAnnouncement);
router.patch('/:id/expire', expireAnnouncement);

export default router;