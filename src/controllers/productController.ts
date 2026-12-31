import { Request, Response } from 'express';
import { AuthRequest } from '../middlewares/authMiddleware';
import { prisma } from '../lib/prisma';
import { AuditService } from '../services/auditService';
import Decimal from 'decimal.js';
import { AuditAction, Prisma } from '@prisma/client';
import { SubscriptionService } from '../services/subscriptionService';
import { applyStockMovement } from '../services/stockMovement';
import { syncProductUnits, validateProductUnits, ProductUnitError } from '../services/productUnits';
import { assertBranch, assertProductBranch } from '../services/unitScope';
import { validateQuantity, quantityToBase, resolveProductUnit } from '@najax/shared/unit-policy';
import { measurementKind, baseUnitForKind, baseUnitConfig } from '@najax/shared/measurement';
import { withProductImageAlias } from '../helpers/productImage';

// The catalogue entry for the base unit of a measurement kind, created on
// demand so the Units page lists the units products actually use.
async function ensureBaseUnit(businessId: string, kind: 'COUNT' | 'WEIGHT' | 'VOLUME') {
    const baseCode = baseUnitForKind(kind);
    const existing = await prisma.unit.findFirst({ where: { businessId, code: { equals: baseCode, mode: 'insensitive' } } });
    if (existing) return existing;
    const canonical = baseUnitConfig(kind);
    try {
        return await prisma.unit.create({
            data: {
                businessId,
                name: canonical.label,
                code: canonical.code,
                category: kind === 'WEIGHT' ? 'Weight' : kind === 'VOLUME' ? 'Volume' : 'Quantity',
                isActive: true,
            },
        });
    } catch {
        return prisma.unit.findFirst({ where: { businessId, code: { equals: baseCode, mode: 'insensitive' } } });
    }
}

export const getProducts = async (req: AuthRequest, res: Response) => {
    try {
        const businessId = req.user?.activeBusinessId;
        // Phase 2 — products are branch-scoped. By default we return
        // products owned by the user's active branch (via session-stored
        // branchId, fallback to Main Branch). Owners can override by
        // passing ?branchId=all to see the full business catalog.
        const memberBranchId = (req.user as any)?.memberBranchId as string | null | undefined;
        const isBusinessAdmin = ['OWNER', 'MANAGER', 'PLATFORM_ADMIN'].includes(req.user?.role);
        const branchParam = String(req.query.branchId || '').trim();
        const scopeAll = branchParam.toUpperCase() === 'ALL';
        let branchId = scopeAll
            ? undefined
            : branchParam || (!isBusinessAdmin && memberBranchId ? memberBranchId : req.user?.activeBranchId);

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

        if (!isBusinessAdmin && (scopeAll || (memberBranchId && branchId !== memberBranchId))) {
            return res.status(403).json({ error: 'You can only view products for your assigned branch' });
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
            where: { businessId },
            select: {
                id: true, name: true, description: true, measurementKind: true, baseUnit: true, piecesPerCarton: true,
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
        if (!source || source.businessId !== businessId) {
            return res.status(404).json({ error: 'Shared product not found' });
        }
        await assertBranch(prisma,req.user,branchId);
        validateQuantity(openingStock,resolveProductUnit(source),{allowZero:true});
        const branch = await prisma.branch.findFirst({ where: { id: branchId, businessId } });
        if (!branch) return res.status(404).json({ error: 'Target branch not found' });
        const existingImport = await prisma.product.findFirst({
            where: { businessId, branchId, sourceProductId },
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
                    lowStockThreshold: source.lowStockThreshold,
                    measurementKind: source.measurementKind, baseUnit: source.baseUnit,
                    purchaseUnitName: source.purchaseUnitName, purchaseUnitQuantity: source.purchaseUnitQuantity,
                    unitId: source.unitId,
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
                        baseUnitQty: unit.baseUnitQty, sellingPrice: unit.sellingPrice, costPrice:unit.costPrice, quantityKind:unit.quantityKind, priceMode:unit.priceMode, conversionQuantity:unit.conversionQuantity, conversionUnitCode:unit.conversionUnitCode, unitCode:unit.unitCode,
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
        const businessId = req.user?.activeBusinessId;

        if (!businessId || !name || costPrice === undefined || sellingPrice === undefined) {
            return res.status(400).json({ error: 'Missing required fields' });
        }

        // The measurement kind of a product decides the base unit it is
        // measured in: pieces, grams or millilitres.
        const kind = measurementKind(req.body.measurementKind || req.body.baseQuantityKind);
        const baseCode = baseUnitForKind(kind);
        if (unit && String(unit).toLowerCase() !== baseCode.toLowerCase()) {
            return res.status(400).json({ error: `A ${kind.toLowerCase()} product is measured in ${baseCode}. Reload the product form and save it again.` });
        }
        let selectedUnit = await ensureBaseUnit(businessId, kind);

        validateProductUnits(units, baseCode);

        // Enforce subscription product limit
        const subCheck = await SubscriptionService.canCreateProduct(businessId);
        if (!subCheck.allowed) {
            return res.status(403).json({ error: subCheck.message || 'Product limit reached for your plan.' });
        }

        // Phase 2 — every product is owned by exactly one branch.
        const memberBranchId = (req.user as any)?.memberBranchId as string | null | undefined;
        const isBusinessAdmin = ['OWNER', 'MANAGER', 'PLATFORM_ADMIN'].includes(req.user?.role);
        let branchId = requestedBranchId || (!isBusinessAdmin && memberBranchId ? memberBranchId : req.user?.activeBranchId);
        if (!branchId) {
            const mainBranch = await prisma.branch.findFirst({
                where: { businessId, isMain: true },
                select: { id: true },
            });
            branchId = mainBranch?.id;
        }
        if (!isBusinessAdmin && memberBranchId && branchId !== memberBranchId) {
            return res.status(403).json({ error: 'You can only create products for your assigned branch' });
        }
        if (!branchId) {
            return res
                .status(400)
                .json({ error: 'No branch available — create a branch first' });
        }

        if (!await prisma.branch.findFirst({ where: { id: branchId, businessId } })) return res.status(403).json({ error: 'Branch does not belong to this business' });
        validateQuantity(stockQuantity || 0, { name: baseUnitConfig(kind).label, quantityKind: kind }, { allowZero: true });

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

        const openingQty = new Decimal(String(stockQuantity || 0));

        const product = await prisma.$transaction(async (tx) => {
            const newProduct = await tx.product.create({
                data: {
                    businessId,
                    branchId,
                    name,
                    categoryId: categoryId || null,
                    brandId: resolvedBrandId,
                    // Prices are kept to six decimal places — the most the
                    // books hold. A price that arrived with more (a quarter
                    // spread over ninety-six pieces) is rounded here.
                    costPrice: new Decimal(String(costPrice)).toDecimalPlaces(6).toString(),
                    sellingPrice: new Decimal(String(sellingPrice)).toDecimalPlaces(6).toString(),
                    wholesalePrice: wholesalePrice || null,
                    minWholesaleQty: minWholesaleQty || 0,
                    stockQuantity: 0,
                    lowStockThreshold: lowStockThreshold !== undefined ? Number(lowStockThreshold) : 5,
                    barcode: barcode || null,
                    description,
                    piecesPerCarton: piecesPerCarton ? Number(piecesPerCarton) : null,
                    piecesPerBag: piecesPerBag ? Number(piecesPerBag) : null,
                    measurementKind: kind,
                    baseUnit: baseCode,
                    purchaseUnitName: req.body.purchaseUnitName || null,
                    purchaseUnitQuantity: req.body.purchaseUnitQuantity ?? null,
                    unitId: selectedUnit?.id || null,
                    imageUrl: primaryImage,
                },
            });

            // Initialize inventory level at 0 for the owning branch
            await tx.inventoryLevel.create({
                data: {
                    productId: newProduct.id,
                    branchId,
                    stockQuantity: 0,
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

            await syncProductUnits(tx, newProduct, units, selectedUnit?.name, barcodeCarton, kind);

            // Opening stock is recorded as its own OPENING_STOCK movement:
            // adds stock without creating a purchase or touching any wallet.
            if (openingQty.gt(0)) {
                await applyStockMovement(tx, {
                    businessId,
                    branchId,
                    productId: newProduct.id,
                    quantity: openingQty,
                    selectedQuantity: req.body.openingQuantity ?? openingQty,
                    unitMultiplier: req.body.openingUnitMultiplier ?? 1,
                    unitName: req.body.openingUnitName ?? baseCode,
                    quantityKind: kind,
                    baseUnitName: baseCode,
                    type: 'OPENING_STOCK',
                    note: 'Opening stock',
                });
            }

            return tx.product.findUniqueOrThrow({ where: { id: newProduct.id }, include: { units: true } });
        }, { timeout: 30000, maxWait: 10000 });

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
        if (error instanceof ProductUnitError) return res.status(400).json({ error: error.message });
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
        const businessId = req.user?.activeBusinessId;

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

        let selectedUnit: Awaited<ReturnType<typeof ensureBaseUnit>> = null;
        const isAdmin = ['OWNER', 'MANAGER', 'PLATFORM_ADMIN'].includes(req.user?.role);
        if (!isAdmin && existingProduct.branchId !== req.user?.memberBranchId) return res.status(403).json({ error: 'Product belongs to another branch' });
        const reviewed = existingProduct.unitConfigIssue && req.body.confirmUnitReview === true && isAdmin && Array.isArray(units) && stockQuantity !== undefined;
        if (existingProduct.unitConfigIssue && !reviewed) return res.status(400).json({ error: 'Review all units and physical stock, then explicitly confirm the unit correction.' });
        // The measurement kind of a product decides the base unit it is
        // measured in. It cannot change once stock has been recorded.
        const kind = measurementKind(req.body.measurementKind || req.body.baseQuantityKind || existingProduct.measurementKind);
        const baseCode = baseUnitForKind(kind);
        if (unit && String(unit).toLowerCase() !== baseCode.toLowerCase()) {
            return res.status(400).json({ error: `A ${kind.toLowerCase()} product is measured in ${baseCode}. Reload the product form and save it again.` });
        }
        selectedUnit = await ensureBaseUnit(businessId, kind);
        validateProductUnits(units, baseCode);
        const kindChanged = kind !== measurementKind(existingProduct.measurementKind) || (existingProduct.baseUnit && existingProduct.baseUnit !== baseCode);
        if (kindChanged && !reviewed) {
            const movements = await prisma.stockLog.count({ where: { productId: id } });
            if (Number(existingProduct.stockQuantity) !== 0 || movements > 0) return res.status(400).json({ error: 'The measurement kind cannot change after stock has been recorded. Create a new product for a different measurement.' });
        }
        if (stockQuantity !== undefined && (!Number.isFinite(Number(stockQuantity)) || Number(stockQuantity) < 0)) return res.status(400).json({ error: 'Stock must be zero or positive' });
        const product = await prisma.$transaction(async tx => {
            await tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${id} FOR UPDATE`;
            const updated = await tx.product.update({
                where: { id },
            data: {
                name,
                categoryId: categoryId || null,
                brandId: brandId || null,
                // Prices are kept to six decimal places — the most the books
                // hold. A price that arrived with more is rounded here.
                costPrice: new Decimal(String(costPrice)).toDecimalPlaces(6).toString(),
                sellingPrice: new Decimal(String(sellingPrice)).toDecimalPlaces(6).toString(),
                wholesalePrice: wholesalePrice !== undefined ? wholesalePrice : existingProduct.wholesalePrice,
                lowStockThreshold: lowStockThreshold !== undefined ? Number(lowStockThreshold) : existingProduct.lowStockThreshold,

                barcode: barcode || null,
                description,
                piecesPerCarton: piecesPerCarton ? Number(piecesPerCarton) : null,
                piecesPerBag: piecesPerBag ? Number(piecesPerBag) : null,
                measurementKind: kind,
                baseUnit: baseCode,
                purchaseUnitName: req.body.purchaseUnitName !== undefined ? req.body.purchaseUnitName || null : existingProduct.purchaseUnitName,
                purchaseUnitQuantity: req.body.purchaseUnitQuantity !== undefined ? req.body.purchaseUnitQuantity ?? null : existingProduct.purchaseUnitQuantity,
                unitConfigIssue: reviewed ? null : existingProduct.unitConfigIssue,
                unitId: selectedUnit?.id || null,
                imageUrl: imageUrl !== undefined ? imageUrl : existingProduct.imageUrl,
            },
            });

            const configured = await syncProductUnits(tx, { ...updated, stockQuantity: stockQuantity ?? updated.stockQuantity }, units, selectedUnit?.name, undefined, kind);
            if (stockQuantity !== undefined) validateQuantity(stockQuantity, configured[0], { allowZero: true });
            if (stockQuantity !== undefined) {
                const level = updated.branchId ? await tx.inventoryLevel.findUnique({ where: { productId_branchId: { productId: id, branchId: updated.branchId } } }) : null;
                const oldStock = Number(level?.stockQuantity ?? updated.stockQuantity);
                const delta = new Decimal(stockQuantity).minus(oldStock).toString();
                if (!new Decimal(delta).isZero()) await applyStockMovement(tx, { businessId, branchId: updated.branchId, productId: id, quantity: delta, type: 'ADJUSTMENT', note: 'Stock adjusted from Edit Product' });
            }
            return tx.product.findUniqueOrThrow({ where: { id }, include: { units: true } });
        }, { timeout: 30000, maxWait: 10000 });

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
        if (error instanceof ProductUnitError) return res.status(400).json({ error: error.message });
        console.error('Update product error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};

export const deleteProduct = async (req: AuthRequest, res: Response) => {
    try {
        const { id } = req.params as { id: string };
        const businessId = req.user?.activeBusinessId;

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
        
        const [saleCount, purchaseCount, refundCount] = await Promise.all([
            prisma.saleItem.count({ where: { productId: id } }),
            prisma.purchaseItem.count({ where: { productId: id } }),
            prisma.refundItem.count({ where: { productId: id } }),
        ]);
        if (saleCount > 0 || purchaseCount > 0 || refundCount > 0) {
            return res.status(409).json({
                error: 'This product has sales or purchase history, so it cannot be deleted.',
            });
        }

        await prisma.$transaction(async (tx) => {
            await tx.heldCartItem.deleteMany({ where: { productId: id } });
            await tx.inventoryLot.deleteMany({ where: { productId: id } });
            await tx.inventoryLevel.deleteMany({ where: { productId: id } });
            await tx.stockLog.deleteMany({ where: { productId: id } });
            await tx.productUnit.deleteMany({ where: { productId: id } });
            await tx.productImage.deleteMany({ where: { productId: id } });
            await tx.product.delete({ where: { id } });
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

/**
 * GET /api/products/:id/inventory?branchId=
 *
 * Returns the per-branch stock breakdown plus FEFO lots for a product.
 * Scoped to the active business so a member can't peek at another tenant.
 * Used by the mobile POS detail, the dashboard stock tile, and the
 * "Edit Product" preview.
 */
export const getProductInventory = async (req: AuthRequest, res: Response) => {
    try {
        const { id } = req.params as { id: string };
        const businessId = req.user?.activeBusinessId;
        const branchId = (req.query.branchId as string) || undefined;

        const product = await prisma.product.findFirst({
            where: { id, businessId },
            select: { id: true, businessId: true },
        });
        if (!product) {
            return res.status(404).json({ error: 'Product not found' });
        }

        const levels = await prisma.inventoryLevel.findMany({
            where: {
                productId: id,
                ...(branchId ? { branchId } : {}),
            },
            include: { branch: { select: { id: true, name: true } } },
            orderBy: { branch: { isMain: 'desc' } },
        });

        const lots = await prisma.inventoryLot.findMany({
            where: {
                productId: id,
                ...(branchId ? { branchId } : {}),
                remainingQuantity: { gt: 0 },
            },
            orderBy: [{ expirationDate: 'asc' }, { receivedAt: 'asc' }],
        });

        res.json({
            productId: id,
            levels: levels.map((l) => ({
                branchId: l.branchId,
                branchName: l.branch?.name ?? null,
                stockQuantity: Number(l.stockQuantity),
                baseQty: Number(l.stockQuantity),
                lots: lots
                    .filter((lot) => lot.branchId === l.branchId)
                    .map((lot) => ({
                        lotNumber: lot.lotNumber ?? null,
                        expirationDate: lot.expirationDate ?? null,
                        receivedAt: lot.receivedAt,
                        remainingQuantity: Number(lot.remainingQuantity),
                        initialQuantity: Number(lot.initialQuantity),
                    })),
            })),
        });
    } catch (error) {
        console.error('Get product inventory:', error);
        res.status(500).json({ error: 'Failed to fetch product inventory' });
    }
};

/**
 * GET /api/products/barcode/:code
 *
 * Mobile scan flow: look up a product by its barcode. Returns the same
 * product shape as GET /api/products so the cart can `addItem(product)`
 * without any further transformation.
 */
export const getProductByBarcode = async (req: AuthRequest, res: Response) => {
    try {
        const code = String(req.params.code || '').trim();
        if (!code) return res.status(400).json({ error: 'barcode is required' });

        const businessId = req.user?.activeBusinessId;
        if (!businessId) {
            return res.status(400).json({ error: 'No active business selected' });
        }

        // The legacy `Product.barcode` column is unique per business; the
        // newer `ProductUnit.barcode` is per-product-unit. Search both.
        const [byLegacy, byProductUnit] = await Promise.all([
            prisma.product.findFirst({
                where: { businessId, barcode: code, branchId: req.user?.memberBranchId || req.user?.activeBranchId || undefined },
                include: {
                    images: true,
                    units: true,
                    unitRef: true,
                    category: true,
                    inventoryLevels: { include: { branch: true } },
                },
            }),
            prisma.productUnit.findFirst({
                where: {
                    barcode: code,
                    product: { businessId, branchId: req.user?.memberBranchId || req.user?.activeBranchId || undefined },
                },
                include: {
                    product: {
                        include: {
                            images: true,
                            units: true,
                            unitRef: true,
                            category: true,
                            inventoryLevels: { include: { branch: true } },
                        },
                    },
                },
            }),
        ]);

        const product = byLegacy ?? byProductUnit?.product;
        if (!product) return res.status(404).json({ error: 'Product not found' });

        res.json({...withProductImageAlias(product),selectedProductUnitId:byLegacy ? product.units.find(u=>u.isBaseUnit)?.id : byProductUnit?.id});
    } catch (error) {
        console.error('Get product by barcode:', error);
        res.status(500).json({ error: 'Failed to look up product' });
    }
};

/**
 * GET /api/products/:id
 *
 * Single-product fetch — used by Edit Product on mobile and by the web
 * dashboard's detail dialog. Returns the same unified shape as
 * GET /api/products so the edit form can prefill from a single payload.
 */
export const getProductById = async (req: AuthRequest, res: Response) => {
    try {
        const { id } = req.params as { id: string };
        const businessId = req.user?.activeBusinessId;
        if(!businessId)return res.status(400).json({error:'Select a business'});
        const product = await prisma.product.findFirst({
            where: { id, businessId },
            include: {
                images: true,
                units: true,
                unitRef: true,
                category: true,
                brand: true,
                inventoryLevels: { include: { branch: true } },
            },
        });
        if (!product) return res.status(404).json({ error: 'Product not found' });
        if(!['OWNER','MANAGER','PLATFORM_ADMIN'].includes(req.user?.role)&&product.branchId!==req.user?.memberBranchId)return res.status(403).json({error:'Product belongs to another branch'});
        res.json(withProductImageAlias(product));
    } catch (error) {
        console.error('Get product by id:', error);
        res.status(500).json({ error: 'Failed to load product' });
    }
};

export const adjustStock = async (req: AuthRequest, res: Response) => {
    try {
        const id = String(req.params.id), businessId = req.user?.activeBusinessId;
        const branchId = req.body.branchId || req.user?.activeBranchId;
        const result = await prisma.$transaction(async tx => {
            await assertBranch(tx, req.user, branchId);
            await tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${id} FOR UPDATE`;
            const product = await tx.product.findUnique({ where: { id }, include: { units: true } });
            assertProductBranch(product, businessId, branchId);
            const key = req.body.productUnitId || req.body.unitName;
            const unit = resolveProductUnit(product!, key);
            const raw = req.body.adjustment ?? req.body.stockQuantity;
            const converted = quantityToBase(product!, raw, unit.id, { signed: req.body.adjustment !== undefined, allowZero: true });
            const level = await tx.inventoryLevel.findUnique({ where: { productId_branchId: { productId: id, branchId } } });
            const delta = req.body.adjustment !== undefined ? converted : converted.minus(level?.stockQuantity || 0);
            const log = await applyStockMovement(tx, { businessId, branchId, productId: id, quantity: delta, type: 'ADJUSTMENT', note: String(req.body.reason || 'Inventory adjustment'), selectedQuantity: raw, unitMultiplier: String(unit.baseUnitQty), unitName: unit.name, quantityKind: unit.quantityKind || 'COUNT', baseUnitName: product!.baseUnit || '' });
            return { newStock: log.newStock, stockQuantity: log.newStock };
        }, { timeout: 30000, maxWait: 10000 });
        return res.json(result);
    } catch (error: any) { return res.status(400).json({ error: error.message || 'Stock adjustment failed' }); }
};
