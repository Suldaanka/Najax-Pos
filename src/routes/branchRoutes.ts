import { Router } from 'express';
import { BranchController } from '../controllers/branchController';
import { checkAuth, checkPermission, checkRole } from '../middlewares/authMiddleware';

const router = Router();

router.use(checkAuth);

// list branches for active business
router.get('/', BranchController.getBranches);

// create new branch (non-main)
router.post('/', checkPermission('branches.write'), BranchController.createBranch);

// list products in the catalog not yet available in this branch — §4, §5
router.get('/:id/available-products', BranchController.availableProducts);

// import products into a branch — spec §1.3, §4
// Owner-only because it changes branch inventory availability.
router.post('/:id/import-products', checkPermission('branches.write'), BranchController.importProducts);

// transfer stock between branches (existing flow, spec §8)
router.post('/transfer', checkPermission('branches.write'), BranchController.transferStock);

// rename / edit a branch
router.put('/:id', checkPermission('branches.write'), BranchController.updateBranch);

// promote a branch to "main"
router.patch('/:id/set-main', checkPermission('branches.write'), BranchController.setMainBranch);

// delete a non-main branch that has no linked business records
router.delete('/:id', checkRole(['OWNER']), BranchController.deleteBranch);

export default router;
