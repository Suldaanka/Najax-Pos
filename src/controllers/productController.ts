import { Request, Response } from 'express';
import { AuthRequest } from '../middlewares/authMiddleware';
import { prisma } from '../lib/prisma';
import { AuditService } from '../services/auditService';
import Decimal from 'decimal.js';
import { AuditAction, Prisma } from '@prisma/client';
import { SubscriptionService } from '../services/subscriptionService';

const withProductImageAlias = <T extends Record<string, any>>(product: T): T => {
    if (!product) return product;
    const imageFromImages = Array.isArray((product as any).images) && (product as any).images.length > 0
        ? (product as any).images[0]?.url ?? null
        : null;
    const image = (product as any).image ?? (product as any).imageUrl ?? imageFromImages ?? null;
    return {
        ...product,
        image,
        imageUrl: (product as any).imageUrl ?? image ?? null,
    } as T;
};

export const getProducts = async (req: AuthRequest, res: Response) => {
    try {
        const businessId = (req.query.businessId as string) || req.user?.activeBusinessId;
        // Phase 2 — products are branch-scoped. By default we return
        // products owned by the user's active branch (via session-stored
        // branchId, fallback to Main Branch). Owners can override by
        // passing ?branchId=all to see the full business catalog.
        const branchParam = (req.query.branchId as string) || '';
        const scopeAll = branchParam === 'all';
        let branchId = scopeAll ? undefined : branchParam || req.user?.activeBranchId;

        if (!businessId) {
            return res.status(400).json({ error: 'businessId is required' });
        }

        // If branchId wasn't provided and the user has no activeBranchId,
        // fall back to the business's Main Branch so the catalog is
        // never empty for the owner.
        if (!branchId && !scopeAll) {
            const mainBranch = await prisma.branch.findFirst({
                where: { businessId, isMain: true },
                select: { id: true },
            });
            branchId = mainBranch?.id;
        }

        const products = await prisma.product.findMany({
            where: {
                businessId,
                ...(scopeAll
                    ? {}
                    : branchId
                      ? { branchId }
                      : { branchId: '__none__' }),
            },
            include: {
                category: true,
                brand: true,
                unitRef: true,
                images: true,
                units: true,
                branch: { select: { id: true, name: true } },
                sourceBranch: { select: { id: true, name: true } },
                inventoryLevels: {
                    where: branchId ? { branchId } : undefined,
                    include: { branch: true },
                },
            },
            orderBy: { createdAt: 'desc' },
        });

        const mappedProducts = branchId
            ? products.map((p) => ({
                  ...p,
                  stockQuantity:
                      p.inventoryLevels[0]?.stockQuantity ?? p.stockQuantity,
              }))
            : products;

        res.json(mappedProducts.map(withProductImageAlias));
    } catch (error) {
        console.error('Get products error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const getSharedCatalog = async (req: AuthRequest, res: Response) => {
    try {
        const businessId = req.user?.activeBusinessId;
        if (!businessId) return res.status(400).json({ error: 'No active business selected' });
        const products = await prisma.product.findMany({
            where: { businessId: { not: businessId } },
            select: {
                id: true, name: true, description: true, unit: true, piecesPerCarton: true,
                piecesPerBag: true, costPrice: true, sellingPrice: true, wholesalePrice: true,
                minWholesaleQty: true, imageUrl: true, sourceProductId: true,
                units: true,
            },
            orderBy: { name: 'asc' },
        });
        return res.json(products.map(withProductImageAlias));
    } catch (error) {
        console.error('Get shared catalog error:', error);
        return res.status(500).json({ error: 'Failed to fetch shared catalog' });
    }
};

export const importSharedProduct = async (req: AuthRequest, res: Response) => {
    try {
        const businessId = req.user?.activeBusinessId;
        const sourceProductId = String(req.body?.sourceProductId || '');
        const openingStock = Number(req.body?.openingStock || 0);
        const branchId = req.body?.branchId || req.user?.activeBranchId;
        if (!businessId || !sourceProductId || !branchId) {
            return res.status(400).json({ error: 'sourceProductId and a target branch are required' });
        }
        if (!Number.isFinite(openingStock) || openingStock < 0) {
            return res.status(400).json({ error: 'openingStock must be a non-negative number' });
        }
        const source = await prisma.product.findUnique({
            where: { id: sourceProductId },
            include: { units: true, images: true },
        });
        if (!source || source.businessId === businessId) {
            return res.status(404).json({ error: 'Shared product not found' });
        }
        const branch = await prisma.branch.findFirst({ where: { id: branchId, businessId } });
        if (!branch) return res.status(404).json({ error: 'Target branch not found' });
        const existingImport = await prisma.product.findFirst({
            where: { businessId, sourceProductId },
            select: { id: true, name: true },
        });
        if (existingImport) {
            return res.status(409).json({ error: `${existingImport.name} is already imported into this business` });
        }

        const imported = await prisma.$transaction(async (tx) => {
            const product = await tx.product.create({
                data: {
                    businessId, branchId, sourceProductId: source.id,
                    name: source.name, description: source.description,
                    piecesPerCarton: source.piecesPerCarton, piecesPerBag: source.piecesPerBag,
                    costPrice: source.costPrice, sellingPrice: source.sellingPrice,
                    wholesalePrice: source.wholesalePrice, minWholesaleQty: source.minWholesaleQty,
                    lowStockThreshold: source.lowStockThreshold, unit: source.unit,
                    stockQuantity: new Prisma.Decimal(openingStock),
                    imageUrl: source.imageUrl,
                },
            });
            await tx.inventoryLevel.create({
                data: { productId: product.id, branchId, stockQuantity: new Prisma.Decimal(openingStock) },
            });
            if (source.images.length) {
                await tx.productImage.createMany({
                    data: source.images.map((image) => ({ productId: product.id, url: image.url, position: image.position })),
                });
            }
            if (source.units.length) {
                await tx.productUnit.createMany({
                    data: source.units.map((unit) => ({
                        productId: product.id, name: unit.name, abbreviation: unit.abbreviation,
                        baseUnitQty: unit.baseUnitQty, sellingPrice: unit.sellingPrice,
                        isBaseUnit: unit.isBaseUnit, barcode: null,
                    })),
                });
            }
            return product;
        });
        return res.status(201).json(withProductImageAlias(imported));
    } catch (error: any) {
        console.error('Import shared product error:', error);
        return res.status(400).json({ error: error.message || 'Failed to import shared product' });
    }
};

export const createProduct = async (req: AuthRequest, res: Response) => {
    try {
        const {
            name,
            categoryId,
            brandId,
            brand: brandName,
            costPrice,
            sellingPrice,
            stockQuantity,
            barcode,
            barcodeCarton,
            description,
            piecesPerCarton,
            piecesPerBag,
            unit,
            unitId,
            imageUrl,
            images,
            wholesalePrice,
            minWholesaleQty,
            units,
            lowStockThreshold,
            branchId: requestedBranchId,
        } = req.body;
        const businessId = req.body.businessId || req.user?.activeBusinessId;

        if (!businessId || !name || costPrice === undefined || sellingPrice === undefined) {
            return res.status(400).json({ error: 'Missing required fields' });
        }

        // Enforce subscription product limit
        const subCheck = await SubscriptionService.canCreateProduct(businessId);
        if (!subCheck.allowed) {
            return res.status(403).json({ error: subCheck.message || 'Product limit reached for your plan.' });
        }

        // Phase 2 — every product is owned by exactly one branch.
        let branchId = requestedBranchId || req.user?.activeBranchId;
        if (!branchId) {
            const mainBranch = await prisma.branch.findFirst({
                where: { businessId, isMain: true },
                select: { id: true },
            });
            branchId = mainBranch?.id;
        }
        if (!branchId) {
            return res
                .status(400)
                .json({ error: 'No branch available — create a branch first' });
        }

        // Resolve brand if brandName was passed
        let resolvedBrandId = brandId || null;
        if (!resolvedBrandId && brandName && brandName.trim()) {
            const existingBrand = await prisma.brand.findFirst({
                where: { businessId, name: { equals: brandName.trim(), mode: 'insensitive' } },
            });
            if (existingBrand) {
                resolvedBrandId = existingBrand.id;
            } else {
                const newBrand = await prisma.brand.create({
                    data: { businessId, name: brandName.trim() },
                });
                resolvedBrandId = newBrand.id;
            }
        }

        const primaryImage = imageUrl || (Array.isArray(images) && images.length > 0 ? images[0] : null);

        const product = await prisma.$transaction(async (tx) => {
            const newProduct = await tx.product.create({
                data: {
                    businessId,
                    branchId,
                    name,
                    categoryId: categoryId || null,
                    brandId: resolvedBrandId,
                    costPrice,
                    sellingPrice,
                    wholesalePrice: wholesalePrice || null,
                    minWholesaleQty: minWholesaleQty || 0,
                    stockQuantity: stockQuantity || 0,
                    lowStockThreshold: lowStockThreshold !== undefined ? Number(lowStockThreshold) : 5,
                    barcode: barcode || null,
                    description,
                    piecesPerCarton: piecesPerCarton ? Number(piecesPerCarton) : null,
                    piecesPerBag: piecesPerBag ? Number(piecesPerBag) : null,
                    unit: unit || 'pcs',
                    unitId: unitId || null,
                    imageUrl: primaryImage,
                },
            });

            // Initialize inventory level for the owning branch
            await tx.inventoryLevel.create({
                data: {
                    productId: newProduct.id,
                    branchId,
                    stockQuantity: stockQuantity || 0,
                },
            });

            // If images provided, persist to ProductImage
            if (primaryImage) {
                await tx.productImage.create({
                    data: {
                        productId: newProduct.id,
                        url: primaryImage,
                        position: 0,
                    },
                });
            }

            // 1. Ensure Base Unit exists
            const baseUnitName = unit || 'Piece';
            const baseUnitCode = unit || 'pcs';
            await tx.productUnit.upsert({
                where: { productId_name: { productId: newProduct.id, name: baseUnitName } },
                update: {
                    abbreviation: baseUnitCode,
                    baseUnitQty: 1,
                    sellingPrice: Number(sellingPrice),
                    isBaseUnit: true,
                },
                create: {
                    productId: newProduct.id,
                    name: baseUnitName,
                    abbreviation: baseUnitCode,
                    baseUnitQty: 1,
                    sellingPrice: Number(sellingPrice),
                    isBaseUnit: true,
                },
            });

            // 2. If piecesPerCarton configured, create/update carton ProductUnit for unit conversions
            if (piecesPerCarton && Number(piecesPerCarton) > 1) {
                await tx.productUnit.upsert({
                    where: { productId_name: { productId: newProduct.id, name: 'Carton' } },
                    update: {
                        abbreviation: 'ctn',
                        baseUnitQty: Number(piecesPerCarton),
                        barcode: barcodeCarton || null,
                        isBaseUnit: false,
                    },
                    create: {
                        productId: newProduct.id,
                        name: 'Carton',
                        abbreviation: 'ctn',
                        baseUnitQty: Number(piecesPerCarton),
                        barcode: barcodeCarton || null,
                        isBaseUnit: false,
                    },
                });
            }

            // 3. If piecesPerBag configured, create/update bag ProductUnit
            if (piecesPerBag && Number(piecesPerBag) > 1) {
                await tx.productUnit.upsert({
                    where: { productId_name: { productId: newProduct.id, name: 'Bag' } },
                    update: {
                        abbreviation: 'bag',
                        baseUnitQty: Number(piecesPerBag),
                        isBaseUnit: false,
                    },
                    create: {
                        productId: newProduct.id,
                        name: 'Bag',
                        abbreviation: 'bag',
                        baseUnitQty: Number(piecesPerBag),
                        isBaseUnit: false,
                    },
                });
            }

            // 4. Custom units
            if (Array.isArray(units)) {
                for (const productUnit of units) {
                    if (!productUnit?.name || Number(productUnit.baseUnitQty) <= 0) continue;
                    await tx.productUnit.upsert({
                        where: { productId_name: { productId: newProduct.id, name: productUnit.name } },
                        update: {
                            abbreviation: productUnit.abbreviation || null,
                            baseUnitQty: Number(productUnit.baseUnitQty),
                            sellingPrice: productUnit.sellingPrice == null ? null : Number(productUnit.sellingPrice),
                            isBaseUnit: Boolean(productUnit.isBaseUnit),
                        },
                        create: {
                            productId: newProduct.id,
                            name: productUnit.name,
                            abbreviation: productUnit.abbreviation || null,
                            baseUnitQty: Number(productUnit.baseUnitQty),
                            sellingPrice: productUnit.sellingPrice == null ? null : Number(productUnit.sellingPrice),
                            isBaseUnit: Boolean(productUnit.isBaseUnit),
                        },
                    });
                }
            }

            return newProduct;
        });

        await AuditService.logAction(
            businessId,
            (req as any).user.id,
            AuditAction.CREATE,
            'PRODUCT',
            product.id,
            `Created product: ${name} (Branch Stock: ${stockQuantity || 0})`,
        );

        res.status(201).json(withProductImageAlias(product));
    } catch (error: any) {
        console.error('Create product error:', error);
        res.status(500).json({ error: 'Internal server error', details: error.message });
    }
};

export const updateProduct = async (req: AuthRequest, res: Response) => {
    try {
        const { id } = req.params as { id: string };
        const {
            name,
            categoryId,
            brandId,
            costPrice,
            sellingPrice,
            stockQuantity,
            barcode,
            description,
            piecesPerCarton,
            piecesPerBag,
            unit,
            unitId,
            imageUrl,
            wholesalePrice,
            lowStockThreshold,
            units,
        } = req.body;
        const businessId = req.body.businessId || req.user?.activeBusinessId;

        if (!businessId) {
            return res.status(400).json({ error: 'businessId is required' });
        }

        const existingProduct = await prisma.product.findUnique({ where: { id } });
        if (!existingProduct) {
            return res.status(404).json({ error: 'Product not found' });
        }
        if (existingProduct.businessId !== businessId) {
            return res.status(403).json({ error: 'Forbidden: Access denied to this product' });
        }

        const product = await prisma.product.update({
            where: { id },
            data: {
                name,
                categoryId: categoryId || null,
                brandId: brandId || null,
                costPrice,
                sellingPrice,
                wholesalePrice: wholesalePrice !== undefined ? wholesalePrice : existingProduct.wholesalePrice,
                lowStockThreshold: lowStockThreshold !== undefined ? Number(lowStockThreshold) : existingProduct.lowStockThreshold,
                stockQuantity,
                barcode: barcode || null,
                description,
                piecesPerCarton: piecesPerCarton ? Number(piecesPerCarton) : null,
                piecesPerBag: piecesPerBag ? Number(piecesPerBag) : null,
                unit,
                unitId: unitId !== undefined ? unitId : existingProduct.unitId,
                imageUrl: imageUrl !== undefined ? imageUrl : existingProduct.imageUrl,
            },
        });
        // 1. Ensure Base Unit exists/updated
        const effectiveUnitName = unit !== undefined ? unit : existingProduct.unit || 'Piece';
        const effectivePrice = sellingPrice !== undefined ? Number(sellingPrice) : Number(existingProduct.sellingPrice);
        await prisma.productUnit.upsert({
            where: { productId_name: { productId: id, name: effectiveUnitName } },
            update: {
                abbreviation: effectiveUnitName,
                baseUnitQty: 1,
                sellingPrice: effectivePrice,
                isBaseUnit: true,
            },
            create: {
                productId: id,
                name: effectiveUnitName,
                abbreviation: effectiveUnitName,
                baseUnitQty: 1,
                sellingPrice: effectivePrice,
                isBaseUnit: true,
            },
        });

        // 2. Carton Unit
        const effectivePPC = piecesPerCarton !== undefined ? Number(piecesPerCarton) : existingProduct.piecesPerCarton;
        if (effectivePPC && Number(effectivePPC) > 1) {
            await prisma.productUnit.upsert({
                where: { productId_name: { productId: id, name: 'Carton' } },
                update: {
                    abbreviation: 'ctn',
                    baseUnitQty: Number(effectivePPC),
                    isBaseUnit: false,
                },
                create: {
                    productId: id,
                    name: 'Carton',
                    abbreviation: 'ctn',
                    baseUnitQty: Number(effectivePPC),
                    isBaseUnit: false,
                },
            });
        }

        // 3. Bag Unit
        const effectivePPB = piecesPerBag !== undefined ? Number(piecesPerBag) : existingProduct.piecesPerBag;
        if (effectivePPB && Number(effectivePPB) > 1) {
            await prisma.productUnit.upsert({
                where: { productId_name: { productId: id, name: 'Bag' } },
                update: {
                    abbreviation: 'bag',
                    baseUnitQty: Number(effectivePPB),
                    isBaseUnit: false,
                },
                create: {
                    productId: id,
                    name: 'Bag',
                    abbreviation: 'bag',
                    baseUnitQty: Number(effectivePPB),
                    isBaseUnit: false,
                },
            });
        }

        // 4. Custom units
        if (Array.isArray(units)) {
            for (const productUnit of units) {
                if (!productUnit?.name || Number(productUnit.baseUnitQty) <= 0) continue;
                await prisma.productUnit.upsert({
                    where: { productId_name: { productId: id, name: productUnit.name } },
                    update: {
                        abbreviation: productUnit.abbreviation || null,
                        baseUnitQty: Number(productUnit.baseUnitQty),
                        sellingPrice: productUnit.sellingPrice == null ? null : Number(productUnit.sellingPrice),
                        isBaseUnit: Boolean(productUnit.isBaseUnit),
                    },
                    create: {
                        productId: id,
                        name: productUnit.name,
                        abbreviation: productUnit.abbreviation || null,
                        baseUnitQty: Number(productUnit.baseUnitQty),
                        sellingPrice: productUnit.sellingPrice == null ? null : Number(productUnit.sellingPrice),
                        isBaseUnit: Boolean(productUnit.isBaseUnit),
                    },
                });
            }
        }

        if (req.user?.id) {
            await AuditService.logAction(
                product.businessId,
                req.user.id,
                AuditAction.UPDATE,
                'PRODUCT',
                product.id,
                `Updated product: ${product.name} (Selling Price: ${product.sellingPrice})`
            );
        }

        res.json(withProductImageAlias(product));
    } catch (error) {
        console.error('Update product error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const deleteProduct = async (req: AuthRequest, res: Response) => {
    try {
        const { id } = req.params as { id: string };
        const businessId = (req.query.businessId as string) || req.user?.activeBusinessId;

        if (!businessId) {
            return res.status(400).json({ error: 'businessId is required' });
        }

        const product = await prisma.product.findUnique({ where: { id } });
        if (!product) {
            return res.status(404).json({ error: 'Product not found' });
        }
        if (product.businessId !== businessId) {
            return res.status(403).json({ error: 'Forbidden: Access denied to this product' });
        }
        
        await prisma.product.delete({
            where: { id },
        });

        if (req.user?.id) {
            await AuditService.logAction(
                product.businessId,
                req.user.id,
                AuditAction.DELETE,
                'PRODUCT',
                product.id,
                `Deleted product: ${product.name}`
            );
        }

        res.status(204).send();
    } catch (error) {
        console.error('Delete product error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const adjustStock = async (req: AuthRequest, res: Response) => {
    try {
        const { id } = req.params as { id: string };
        const { stockQuantity, adjustment, branchId, reason } = req.body;
        const businessId = req.body.businessId || req.user?.activeBusinessId;

        const product = await prisma.product.findUnique({ where: { id } });
        if (!product) return res.status(404).json({ error: 'Product not found' });
        if (businessId && product.businessId !== businessId) {
            return res.status(403).json({ error: 'Forbidden: Access denied to this product' });
        }

        let targetBranchId = branchId;
        if (!targetBranchId) {
            const mainBranch = await prisma.branch.findFirst({
                where: { businessId: product.businessId, isMain: true }
            });
            targetBranchId = mainBranch?.id;
        }
        if (!targetBranchId) {
            return res.status(400).json({ error: 'No branch specified and no main branch found' });
        }

        // Resolve the new absolute stock for this branch.
        //  - `adjustment` (delta) is the preferred spec — +5 or -3.
        //  - `stockQuantity` (absolute) is kept for backward-compat with
        //    any older callers.
        let newStock: number;
        let existing: { stockQuantity: Decimal } | null = null;
        if (typeof adjustment === "number" && !isNaN(adjustment)) {
            existing = await prisma.inventoryLevel.findUnique({
                where: {
                    productId_branchId: { productId: id, branchId: targetBranchId as string },
                },
                select: { stockQuantity: true },
            });
            const current = existing ? Number(existing.stockQuantity) : 0;
            newStock = current + Number(adjustment);
        } else if (typeof stockQuantity === "number" && !isNaN(stockQuantity)) {
            newStock = Number(stockQuantity);
        } else {
            return res.status(400).json({
                error: "Either 'stockQuantity' (absolute) or 'adjustment' (delta) is required",
            });
        }

        // Use transaction to keep InventoryLevel and Product.stockQuantity
        // consistent across the catalog.
        const result = await prisma.$transaction(async (tx) => {
            const inv = await tx.inventoryLevel.upsert({
                where: {
                    productId_branchId: { productId: id, branchId: targetBranchId as string },
                },
                update: { stockQuantity: new Decimal(newStock) },
                create: {
                    productId: id,
                    branchId: targetBranchId as string,
                    stockQuantity: new Decimal(newStock),
                },
            });

            // Update global product stock (sum of all branch levels)
            const allLevels = await tx.inventoryLevel.findMany({ where: { productId: id } });
            const totalStock = allLevels.reduce(
                (sum, level) => sum.plus(level.stockQuantity),
                new Decimal(0),
            );
            await tx.product.update({
                where: { id },
                data: { stockQuantity: totalStock },
            });

            // Record the ledger so audit / inventory_logs surfaces the
            // adjustment.
            await tx.stockLog.create({
                data: {
                    businessId: product.businessId,
                    branchId: targetBranchId as string,
                    productId: id,
                    type: "ADJUSTMENT",
                    quantity: new Decimal(
                        typeof adjustment === "number" ? adjustment : 0,
                    ),
                    oldStock: existing
                        ? new Decimal(Number(existing.stockQuantity))
                        : new Decimal(0),
                    newStock: new Decimal(newStock),
                    note: reason
                        ? String(reason).slice(0, 200)
                        : typeof adjustment === "number"
                          ? `Adjusted by ${adjustment}`
                          : `Set to ${newStock}`,
                },
            });

            return inv;
        }, { timeout: 30_000, maxWait: 5_000 });

        if (req.user?.id) {
            await AuditService.logAction(
                product.businessId,
                req.user.id,
                AuditAction.UPDATE,
                "PRODUCT",
                product.id,
                `Adjusted stock for ${product.name} at branch ${targetBranchId}: ${
                    typeof adjustment === "number"
                        ? `${adjustment > 0 ? "+" : ""}${adjustment} → ${newStock}`
                        : `set to ${newStock}`
                }`,
            );
        }

        res.json({ ...result, newStock });
    } catch (error: any) {
        console.error("Adjust stock error:", error);
        res.status(500).json({ error: "Internal server error", details: error.message });
    }
};
