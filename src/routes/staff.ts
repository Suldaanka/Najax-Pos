import { Router } from 'express';
import { getStaff, removeStaff, getStaffPerformance } from '../controllers/staffController';
import { checkAuth, checkPermission } from '../middlewares/authMiddleware';

const router = Router();

router.get('/performance', checkAuth, getStaffPerformance);
router.get('/', checkAuth, getStaff);
router.delete('/:id', checkAuth, checkPermission('staff.manage'), removeStaff);

export default router;
