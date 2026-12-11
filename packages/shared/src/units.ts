// Single source of truth for unit family inference, formatting, fractional detection.

import {allowsFraction} from '../unit-policy';
import type { Product, ProductUnit } from './types';

export type UnitFamily = 'quantity_packaging' | 'weight' | 'volume' | 'length';

const WEIGHT_TOKENS = new Set(['kgs', 'kg', 'kilogram', 'kilograms', 'g', 'gram', 'grams', 'mg']);
const VOLUME_TOKENS = new Set(['ltr', 'lts', 'l', 'liter', 'litre', 'liters', 'litres', 'ml', 'milliliter']);
const LENGTH_TOKENS = new Set(['m', 'meter', 'metre', 'cm', 'mm', 'in', 'ft']);

/**
 * Determine the unit family for a unit name OR category.
 * Falls back to 'quantity_packaging' for unrecognized units (pcs, box, carton).
 */
export function inferUnitFamily(
  nameOrCode?: string | null,
  category?: string | null,
): UnitFamily {
  if (category) {
    const c = category.toLowerCase();
    if (c.includes('weight')) return 'weight';
    if (c.includes('volume')) return 'volume';
    if (c.includes('length')) return 'length';
  }
  if (!nameOrCode) return 'quantity_packaging';
  const t = nameOrCode.trim().toLowerCase();
  if (WEIGHT_TOKENS.has(t)) return 'weight';
  if (VOLUME_TOKENS.has(t)) return 'volume';
  if (LENGTH_TOKENS.has(t)) return 'length';
  return 'quantity_packaging';
}

/**
 * Overload that accepts the full ProductUnit (with optional category)
 * so callers can pass either a product unit row or a stringly-typed
 * fallback. Used by mobile & web cart steppers.
 */
export function inferUnitFamilyForUnit(unit: { name?: string | null; abbreviation?: string | null; category?: string | null } | null | undefined): UnitFamily {
  if (!unit) return 'quantity_packaging';
  const category = (unit as any).category ?? null;
  if (category) return inferUnitFamily(null, category);
  return inferUnitFamily(unit.name ?? unit.abbreviation ?? null);
}

/**
 * Format a base-unit quantity for display.
 * - Integer when family is quantity_packaging
 * - 2 decimals otherwise
 */
export function formatBaseStock(
  product: Pick<Product, 'baseUnit'> & { units?: ProductUnit[] },
  baseQty: number | string,
): string {
  const n = typeof baseQty === 'number' ? baseQty : Number(baseQty);
  if (!Number.isFinite(n)) return '0';
  // Use the base product unit if we can
  const baseProductUnit = (product.units ?? []).find((u) => u.isBaseUnit);
  const family = inferUnitFamily(
    baseProductUnit?.name ?? baseProductUnit?.abbreviation ?? product.baseUnit,
    baseProductUnit?.category as any,
  );
  if (family === 'quantity_packaging') return Number(n.toFixed(6)).toString();
  return Number(n.toFixed(6)).toString();
}

/**
 * True when the base unit is a fractional one (kg, liter, etc.) — used by
 * cart stepper logic.
 */
export function isFractionalUnit(
  unit?: Pick<ProductUnit, 'name' | 'abbreviation'> | Pick<Product, 'baseUnit'> | null | undefined,
  fallbackCode?: string | null,
): boolean {
  return allowsFraction(unit as any);
}
