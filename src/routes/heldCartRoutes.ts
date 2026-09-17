import { Router } from 'express';
import { HeldCartController } from '../controllers/heldCartController';
import { checkAuth } from '../middlewares/authMiddleware';

const router = Router();

router.use(checkAuth);
router.get('/', HeldCartController.list);
router.get('/:id', HeldCartController.getOne);
router.post('/', HeldCartController.create);
router.delete('/:id', HeldCartController.remove);

export default router;
