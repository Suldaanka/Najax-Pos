import { Router } from 'express';
import { UploadController } from '../controllers/uploadController';
import { checkAuth } from '../middlewares/authMiddleware';

const router = Router();

// Upload endpoint for products, avatars, logos
router.post('/image', checkAuth, UploadController.uploadImage as any);

export default router;
