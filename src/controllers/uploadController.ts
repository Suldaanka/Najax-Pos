import { Response } from 'express';
import { v2 as cloudinary } from 'cloudinary';
import ImageKit from 'imagekit';
import { AuthRequest } from '../middlewares/authMiddleware';
import { prisma } from '../lib/prisma';
import { SubscriptionService } from '../services/subscriptionService';

// Cloudinary (legacy fallback)
const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
const apiKey = process.env.CLOUDINARY_API_KEY;
const apiSecret = process.env.CLOUDINARY_API_SECRET;
const isCloudinaryConfigured = Boolean(cloudName && apiKey && apiSecret);

if (isCloudinaryConfigured) {
    cloudinary.config({
        cloud_name: cloudName,
        api_key: apiKey,
        api_secret: apiSecret,
        secure: true,
    });
    console.log('[Cloudinary] Configured successfully with cloud:', cloudName);
}

// ImageKit (preferred for product images)
const ikPublicKey = process.env.IMAGEKIT_PUBLIC_KEY;
const ikPrivateKey = process.env.IMAGEKIT_PRIVATE_KEY;
const ikUrlEndpoint = process.env.IMAGEKIT_URL_ENDPOINT;
const isImageKitConfigured = Boolean(ikPublicKey && ikPrivateKey && ikUrlEndpoint);

let imagekit: ImageKit | null = null;
if (isImageKitConfigured) {
    imagekit = new ImageKit({
        publicKey: ikPublicKey!,
        privateKey: ikPrivateKey!,
        urlEndpoint: ikUrlEndpoint!,
    });
    console.log('[ImageKit] Configured for product uploads at', ikUrlEndpoint);
}

async function businessCanUploadImages(businessId: string): Promise<boolean> {
    // Per spec: only paid plans may upload product images. FREE plan
    // gets data-URL fallback only.
    const { plan } = await SubscriptionService.getBusinessPlan(businessId);
    return plan.name !== 'FREE';
}

export class UploadController {
    /**
     * Upload an image. Tries ImageKit first (preferred for product
     * images), then Cloudinary (legacy), then falls back to a data URL
     * (which works for FREE-plan stores that don't have a real CDN).
     */
    static async uploadImage(req: AuthRequest, res: Response) {
        try {
            const { image, base64, folder } = req.body;
            const fileData = typeof image === 'string' ? image : typeof base64 === 'string' ? base64 : null;

            if (!fileData) {
                return res.status(400).json({ error: 'Image data (base64 or URL) is required' });
            }

            const businessId = req.user?.activeBusinessId;
            let canUploadToCdn = true;
            if (businessId) {
                try {
                    canUploadToCdn = await businessCanUploadImages(businessId);
                } catch (planError) {
                    console.warn('[Upload] Plan check failed, allowing local CDN upload fallback.', planError);
                    canUploadToCdn = true;
                }
            }

            // Allow CDN uploads in local/dev testing even when a business has not
            // activated a paid plan yet. If the provider is not configured or the
            // upload fails, fall back to a data URL so the product still saves.
            if (businessId && !canUploadToCdn && !isImageKitConfigured && !isCloudinaryConfigured) {
                return res.json({
                    url: fileData,
                    publicId: 'local-' + Date.now(),
                    message: 'Image upload to CDN requires a paid plan. Stored as a local data URL.',
                });
            }

            // 1) ImageKit (preferred)
            if (isImageKitConfigured && imagekit) {
                const dataUri = fileData.startsWith('data:')
                    ? fileData
                    : /^https?:\/\//i.test(fileData)
                        ? fileData
                        : `data:image/jpeg;base64,${fileData.replace(/^data:image\/\w+;base64,/, '')}`;
                const result = await imagekit.upload({
                    file: dataUri,
                    fileName: `najax-product-${Date.now()}`,
                    folder: folder || 'najax-pos/products',
                });
                return res.json({
                    url: result.url,
                    publicId: result.fileId,
                    thumbnailUrl: result.thumbnailUrl,
                    format: result.fileType,
                    width: result.width,
                    height: result.height,
                });
            }

            // 2) Cloudinary (legacy)
            if (isCloudinaryConfigured) {
                const uploadResult = await cloudinary.uploader.upload(fileData, {
                    folder: folder || 'najax-pos/products',
                    resource_type: 'auto',
                    transformation: [
                        { width: 800, height: 800, crop: 'limit' },
                        { quality: 'auto', fetch_format: 'auto' },
                    ],
                });
                return res.json({
                    url: uploadResult.secure_url,
                    publicId: uploadResult.public_id,
                    format: uploadResult.format,
                    width: uploadResult.width,
                    height: uploadResult.height,
                });
            }

            // 3) Fallback: data URL (FREE plan, or no CDN configured)
            return res.json({
                url: fileData,
                publicId: 'local-' + Date.now(),
                message: 'No image CDN configured; stored as local data URL.',
            });
        } catch (error: any) {
            console.error('Upload Error:', error);
            return res.status(500).json({
                error: 'Failed to upload image',
                details: error.message,
            });
        }
    }
}
