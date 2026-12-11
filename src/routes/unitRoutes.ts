import { Router } from 'express';
import { UnitController } from '../controllers/unitController';
import { checkAuth, checkRole } from '../middlewares/authMiddleware';

const router = Router();

// Any authenticated user with active business can list units
router.get('/', checkAuth, UnitController.getUnits as any);

// Authenticated business members can manage units
router.post('/', checkAuth, checkRole(['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'INVENTORY_MANAGER', 'BRANCH_MANAGER']), UnitController.createUnit as any);
router.put('/:id', checkAuth, checkRole(['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'INVENTORY_MANAGER', 'BRANCH_MANAGER']), UnitController.updateUnit as any);
router.patch('/:id/toggle-active', checkAuth, checkRole(['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'INVENTORY_MANAGER', 'BRANCH_MANAGER']), UnitController.toggleActive as any);
router.delete('/:id', checkAuth, checkRole(['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'INVENTORY_MANAGER', 'BRANCH_MANAGER']), UnitController.deleteUnit as any);

export default router;
