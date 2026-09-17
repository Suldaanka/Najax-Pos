// UnitConversion — single, reusable conversion engine.
//
// Every place that touches stock MUST go through this service:
//   - SaleController.createSale
//   - BranchController.transferStock
//   - StockTransferController.complete
//   - PurchaseController.create
//   - AdjustStock
//
// Why: a "Carton" means different things for different products
// (24 pieces of Coke vs 48 bottles of water). The ProductUnit rows
// are per-product so the conversion lives at the product level. The
// base unit is the canonical quantity stored in the DB; everything
// else is a display-only conversion.
//
// Functions:
//   - toBaseUnit(product, quantity, unitName)        -> number (base qty)
//   - fromBaseUnit(product, baseQuantity, unitName)   -> number (qty in that unit)
//
// Helper for human-friendly display:
//   - formatBase(product, baseQuantity)               -> "4 dozen + 5 pieces"

import { prisma } from "../lib/prisma";
import Decimal from "decimal.js";

export type ProductForConversion = {
  id: string;
  unit: string | null;            // fallback short code (e.g. "pcs")
  piecesPerCarton?: number | null;
  piecesPerBag?: number | null;
  units: Array<{
    id: string;
    name: string;                  // "Piece", "Carton"
    abbreviation: string | null;
    baseUnitQty: Decimal | { toString(): string } | number | string;
    isBaseUnit: boolean;
  }>;
};

/**
 * Convert a quantity in a given unit to the product's base unit.
 *
 * @param product   product with ProductUnit[] loaded
 * @param quantity  amount (in `unitName` terms)
 * @param unitName  unit key — the ProductUnit.name OR the legacy product.unit code
 * @returns base-unit quantity (rounded to 6 dp; not rounded to int because
 *          weight/volume products may have fractional base units like Kg).
 */
export function toBaseUnit(
  product: ProductForConversion,
  quantity: number | string,
  unitName: string | null | undefined,
): number {
  const q = Number(quantity);
  if (!Number.isFinite(q)) return 0;

  const units = product.units || [];
  const base = units.find((u) => u.isBaseUnit);
  // If no explicit base unit marked, treat product.unit code as base.
  const fallbackBaseName = base?.name ?? product.unit ?? "pcs";

  if (!unitName || unitName.toLowerCase() === fallbackBaseName.toLowerCase()) return q;

  const norm = String(unitName).toLowerCase();
  const u = units.find(
    (x) =>
      x.id === unitName ||
      x.name.toLowerCase() === norm ||
      (x.abbreviation ?? "").toLowerCase() === norm,
  );
  if (u) {
    const factor = new Decimal(String(u.baseUnitQty));
    return q * factor.toNumber();
  }

  // Fallback if Carton/Bag not in units array but product has piecesPerCarton / piecesPerBag
  if ((norm === 'carton' || norm === 'ctn') && product.piecesPerCarton && Number(product.piecesPerCarton) > 1) {
    return q * Number(product.piecesPerCarton);
  }
  if ((norm === 'bag' || norm === 'pk') && product.piecesPerBag && Number(product.piecesPerBag) > 1) {
    return q * Number(product.piecesPerBag);
  }

  return q;
}

/**
 * Convert a quantity in the product's base unit into a chosen selling unit.
 * Returns the base quantity unchanged if no matching unit is found.
 */
export function fromBaseUnit(
  product: ProductForConversion,
  baseQuantity: number | string,
  unitName: string | null | undefined,
): number {
  const q = Number(baseQuantity);
  if (!Number.isFinite(q)) return 0;

  const units = product.units || [];
  const fallbackBaseName = units.find((u) => u.isBaseUnit)?.name ?? product.unit ?? "pcs";

  if (!unitName || unitName.toLowerCase() === fallbackBaseName.toLowerCase()) return q;

  const norm = String(unitName).toLowerCase();
  const u = units.find(
    (x) =>
      x.id === unitName ||
      x.name.toLowerCase() === norm ||
      (x.abbreviation ?? "").toLowerCase() === norm,
  );
  if (u) {
    const factor = new Decimal(String(u.baseUnitQty));
    if (factor.eq(0)) return q;
    return q / factor.toNumber();
  }

  if ((norm === 'carton' || norm === 'ctn') && product.piecesPerCarton && Number(product.piecesPerCarton) > 1) {
    return q / Number(product.piecesPerCarton);
  }
  if ((norm === 'bag' || norm === 'pk') && product.piecesPerBag && Number(product.piecesPerBag) > 1) {
    return q / Number(product.piecesPerBag);
  }

  return q;
}

/**
 * Human-friendly stock display, e.g. "4 dozen + 5 pieces" or "5 cartons".
 *
 * Strategy:
 *   1. If the largest conversion unit divides cleanly, use it alone.
 *   2. Otherwise use the largest + remainder in the base unit.
 *   3. Fall back to "96 pieces" when no conversions exist.
 */
export function formatBaseStock(
  product: ProductForConversion,
  baseQty: number | string,
): string {
  const q = Number(baseQty);
  if (!Number.isFinite(q)) return "—";

  const units = (product.units ?? [])
    .filter((u) => !u.isBaseUnit && new Decimal(String(u.baseUnitQty)).gt(1))
    .sort((a, b) => Number(b.baseUnitQty) - Number(a.baseUnitQty));

  if (units.length === 0) {
    const baseName = (product.units ?? []).find((u) => u.isBaseUnit)?.name ?? product.unit ?? "pcs";
    return `${q} ${baseName}`;
  }

  // Find the largest unit that divides cleanly into q.
  for (const u of units) {
    const factor = Number(u.baseUnitQty);
    if (factor > 0 && q >= factor && q % factor === 0) {
      const whole = q / factor;
      return `${whole} ${u.name}${whole === 1 ? "" : "s"}`;
    }
  }

  // Fall back to "largest + remainder in base" so the user sees both.
  const big = units[0];
  const bigFactor = Number(big.baseUnitQty);
  const whole = Math.floor(q / bigFactor);
  const rem = q - whole * bigFactor;
  const baseName =
    (product.units ?? []).find((u) => u.isBaseUnit)?.name ?? product.unit ?? "pcs";

  if (whole <= 0) {
    return `${q} ${baseName}`;
  }
  const remLabel = rem === 0 ? "" : ` + ${rem} ${baseName}`;
  return `${whole} ${big.name}${whole === 1 ? "" : "s"}${remLabel}`;
}

/**
 * Find a ProductUnit by code/name/abbreviation. Useful for handlers
 * that accept a unitName OR abbreviation.
 */
export function findUnit(
  product: ProductForConversion,
  unitName: string | null | undefined,
) {
  if (!unitName) return null;
  const norm = String(unitName).toLowerCase();
  return (
    product.units.find(
      (u) =>
        u.id === unitName ||
        u.name.toLowerCase() === norm ||
        (u.abbreviation ?? "").toLowerCase() === norm,
    ) ?? null
  );
}

/**
 * Load the full conversion graph for a list of product ids in one query
 * (so the sales / purchases / dashboard controllers can call this once
 * per request rather than per line).
 */
export async function loadProductsForConversion(
  productIds: string[],
  tx: any = prisma,
) {
  if (productIds.length === 0) return new Map();
  const rows = await tx.product.findMany({
    where: { id: { in: productIds } },
    select: {
      id: true,
      unit: true,
      piecesPerCarton: true,
      piecesPerBag: true,
      units: {
        select: {
          id: true,
          name: true,
          abbreviation: true,
          baseUnitQty: true,
          isBaseUnit: true,
        },
      },
    },
  });
  return new Map(rows.map((r: any) => [r.id, r as ProductForConversion]));
}
