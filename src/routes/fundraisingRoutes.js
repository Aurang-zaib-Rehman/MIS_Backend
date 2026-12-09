import { Router } from 'express';
import {
  createCampaign,
  listCampaigns,
  getCampaign,
  updateCampaign,
  changeCampaignStatus,
} from '../controller/fundraisingController.js';
import { authenticate, authorize } from '../middleware/auth.js';

const router = Router();

// Only an admin manages fundraising campaigns
router.use(authenticate, authorize('admin'));

router.post('/', createCampaign);
router.get('/', listCampaigns);
router.get('/:id', getCampaign);
router.put('/:id', updateCampaign);
router.patch('/:id/status', changeCampaignStatus);

export default router;