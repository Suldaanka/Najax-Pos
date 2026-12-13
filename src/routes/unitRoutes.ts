import { Router } from 'express';
import { UnitController } from '../controllers/unitController';
import { checkAuth, checkPermission } from '../middlewares/authMiddleware';

const router = Router();

// Any authenticated user with active business can list units
router.get('/', checkAuth, UnitController.getUnits as any);

// Authenticated business members can manage units
router.post('/', checkAuth, checkPermission('units.write'), UnitController.createUnit as any);
router.put('/:id', checkAuth, checkPermission('units.write'), UnitController.updateUnit as any);
router.patch('/:id/toggle-active', checkAuth, checkPermission('units.write'), UnitController.toggleActive as any);
router.delete('/:id', checkAuth, checkPermission('units.write'), UnitController.deleteUnit as any);

export default router;
