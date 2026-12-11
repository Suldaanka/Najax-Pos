import { Prisma } from '@prisma/client';
import { resolveUnitDrafts, validateQuantity, UnitConfigurationError } from '@najax/shared/unit-policy';
import { measurementKind, baseUnitForKind, unitForCode } from '@najax/shared/measurement';
export { UnitConfigurationError as ProductUnitError } from '@najax/shared/unit-policy';

export function validateProductUnits(units: unknown, _baseCode: string) {
    if (units !== undefined && !Array.isArray(units)) throw new UnitConfigurationError('Product units must be a list');
}

// A product is measured in one kind and its stock is kept in the smallest unit
// of that kind: pieces, grams or millilitres. A carton or a sack is a selling
// unit that says how many base units it holds.
export async function syncProductUnits(tx: Prisma.TransactionClient, product: any, units?: any[], baseName?: string, _cartonBarcode?: string, baseKind?: string) {
    const existing = await tx.productUnit.findMany({ where: { productId: product.id } });
    const catalogue = await tx.unit.findMany({ where: { businessId: product.businessId, isActive: true } });

    const kind = measurementKind(product.measurementKind || baseKind || existing.find(u => u.isBaseUnit)?.quantityKind);
    const baseCode = baseUnitForKind(kind);

    const catalogueKind = (u: any): 'COUNT' | 'WEIGHT' | 'VOLUME' => {
        const category = String(u?.category || '').toLowerCase();
        return u?.measurementType || (category === 'weight' ? 'WEIGHT' : category === 'volume' ? 'VOLUME' : 'COUNT');
    };

    const lookup = (row: any, isBase: boolean = false) => {
        const rowAbbr = String(row.abbreviation || row.code || '').trim();
        const rowName = String(row.name || '').trim();

        const entry = catalogue.find(u =>
            (row.catalogueUnitId && u.id === row.catalogueUnitId) ||
            (rowAbbr && u.code.toLowerCase() === rowAbbr.toLowerCase()) ||
            (rowName && (u.name.toLowerCase() === rowName.toLowerCase() || u.code.toLowerCase() === rowName.toLowerCase()))
        );

        // The measurement unit this row stands for. The catalogue only names
        // the unit; the product's own kind decides how it is measured.
        const unitCode = String(row.unitCode || entry?.code || rowAbbr).trim();
        const builtIn = unitForCode(kind, unitCode);
        const entryKind = entry ? catalogueKind(entry) : null;
        if (entry && entryKind && entryKind !== kind && entryKind !== 'COUNT') {
            throw new UnitConfigurationError(`A ${kind.toLowerCase()} product cannot use the ${entry.name} unit`);
        }
        // A package is always counted in whole packages; a measured unit of
        // this kind accepts decimals.
        const quantityKind = builtIn ? (builtIn.packaging ? 'COUNT' : kind) : (entryKind === 'COUNT' ? 'COUNT' : kind);

        const name = isBase
            ? (entry?.name || builtIn?.label || baseCode)
            : (rowName || entry?.name || builtIn?.label || rowAbbr || 'Unit');
        const abbreviation = isBase ? baseCode : (rowAbbr || entry?.code || unitCode);

        return { ...row, name, abbreviation, unitCode, quantityKind, isBaseUnit: isBase };
    };

    const existingBase = existing.find(u => u.isBaseUnit);
    const baseInput = {
        // Reuse the base row only when it already uses the base unit of this
        // kind, so a conversion never overwrites another unit.
        id: existingBase && String(existingBase.abbreviation || '').toLowerCase() === baseCode ? existingBase.id : undefined,
        name: baseName,
        abbreviation: baseCode,
        unitCode: baseCode,
        baseUnitQty: 1,
        costPrice: product.costPrice,
        sellingPrice: product.sellingPrice,
        barcode: product.barcode,
        quantityKind: kind,
    };

    const baseRow = lookup(baseInput, true);
    const additionalInput = units ?? existing.filter(u => !u.isBaseUnit);
    const additionalRows = additionalInput.map(u => lookup(u, false));

    const rows = resolveUnitDrafts(baseRow, additionalRows, { kind });
    validateQuantity(product.stockQuantity, rows[0], { allowZero: true });

    const keep: string[] = [];
    for (const row of rows) {
        const match = existing.find(u => row.id ? u.id === row.id : (u.name.toLowerCase() === row.name.toLowerCase() || (!!row.abbreviation && u.abbreviation?.toLowerCase() === row.abbreviation.toLowerCase())));
        const data = {
            name: row.name,
            abbreviation: row.abbreviation,
            unitCode: row.unitCode || null,
            baseUnitQty: row.baseUnitQty,
            sellingPrice: String(row.sellingPrice),
            costPrice: String(row.costPrice),
            quantityKind: row.quantityKind!,
            priceMode: row.priceMode === 'AUTO' ? 'AUTO' : 'MANUAL',
            isBaseUnit: !!row.isBaseUnit,
            barcode: row.barcode || null,
            conversionQuantity: row.isBaseUnit ? null : row.conversionQuantity || null,
            conversionUnitCode: row.isBaseUnit ? null : row.conversionUnitCode || null,
        };
        const saved = match
            ? await tx.productUnit.update({ where: { id: match.id }, data })
            : await tx.productUnit.create({ data: { ...data, productId: product.id } });
        keep.push(saved.id);
    }

    await tx.productUnit.deleteMany({ where: { productId: product.id, id: { notIn: keep } } });

    // Derive pieces per carton when the product is counted in pieces.
    const carton = kind === 'COUNT'
        ? rows.find(r => (r.abbreviation?.toLowerCase() === 'ctn' || r.name?.toLowerCase().includes('carton')) && !r.isBaseUnit)
        : undefined;
    await tx.product.update({
        where: { id: product.id },
        data: {
            piecesPerCarton: carton && Number.isInteger(Number(carton.baseUnitQty)) ? Number(carton.baseUnitQty) : null,
            piecesPerBag: null,
        },
    });

    return rows;
}
