import { Router } from 'express';
import { UnitController } from '../controllers/unitController';
import { checkAuth, checkRole } from '../middlewares/authMiddleware';

const router = Router();

// Any authenticated user with active business can list units
router.get('/', checkAuth, UnitController.getUnits as any);

// Only Owner / Admin can create, edit, toggle, or delete units
router.post('/', checkAuth, checkRole(['OWNER', 'PLATFORM_ADMIN']), UnitController.createUnit as any);
router.put('/:id', checkAuth, checkRole(['OWNER', 'PLATFORM_ADMIN']), UnitController.updateUnit as any);
router.patch('/:id/toggle-active', checkAuth, checkRole(['OWNER', 'PLATFORM_ADMIN']), UnitController.toggleActive as any);
router.delete('/:id', checkAuth, checkRole(['OWNER', 'PLATFORM_ADMIN']), UnitController.deleteUnit as any);

export default router;
