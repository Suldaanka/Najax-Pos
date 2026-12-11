import Decimal from 'decimal.js';

export type MeasurementKind = 'COUNT' | 'WEIGHT' | 'VOLUME';

export interface MeasurementUnit {
  code: string;
  label: string;
  /** Base units one of this unit holds. Absent for packaging units. */
  factor?: number;
  /** Packaging units are sized per product. */
  packaging?: boolean;
}

export interface KindConfig {
  kind: MeasurementKind;
  baseUnit: string;
  baseLabel: string;
  baseLabelPlural: string;
}

export const MEASUREMENT_KINDS: MeasurementKind[];
export const KIND_CONFIG: Record<MeasurementKind, KindConfig>;
export const UNITS_BY_KIND: Record<MeasurementKind, MeasurementUnit[]>;

export function measurementKind(value: unknown): MeasurementKind;
export function baseUnitForKind(kind: unknown): string;
export function baseUnitConfig(kind: unknown): { code: string; label: string };
export function kindForUnitCode(code: unknown): MeasurementKind;
export function unitsForKind(kind: unknown): MeasurementUnit[];
export function unitForCode(kind: unknown, code: unknown): MeasurementUnit | null;
export function isPackagingUnit(kind: unknown, code: unknown): boolean;
export function baseUnitsPerUnit(kind: unknown, code: unknown): Decimal | null;
export function measuredUnitsForKind(kind: unknown): MeasurementUnit[];
export function packagingUnitsForKind(kind: unknown): MeasurementUnit[];
export function priceUnitForKind(kind: unknown): string;
export function priceUnitsForKind(kind: unknown): MeasurementUnit[];
/**
 * Keep the price worth the same amount when the measurement kind changes.
 * The price is stored per BASE unit, so switching a product from pieces to
 * grams would otherwise turn "$1 a piece" into "$1 a gram".
 */
export function reanchorPrice(
    price: unknown,
    fromKind: unknown,
    fromUnit: unknown,
    toKind: unknown,
    toUnit: unknown,
): number;
/**
 * The price in the unit a shopkeeper thinks in — per kilogram, per litre,
 * per piece — rather than the raw per-base-unit number that is stored.
 */
export function salePrice(product: {
    sellingPrice?: unknown;
    measurementKind?: unknown;
    quantityKind?: unknown;
} | null | undefined): { amount: number; unitCode: string; unitLabel: string };
/**
 * The unit stock is sized and counted in when setting a product up —
 * pieces, kilograms, litres. The database keeps counting in the base unit,
 * so the product form converts on the way in and out.
 */
export function stockUnitForKind(kind: unknown): MeasurementUnit;
/** An amount in the stock unit (kg, L, pcs) expressed in base units (g, ml, pcs). */
export function stockToBase(kind: unknown, value: unknown): number;
/** An amount in base units (g, ml, pcs) expressed in the stock unit (kg, L, pcs). */
export function baseToStock(kind: unknown, value: unknown): number;
/** A quantity the cashier typed: "2", "0.5" or a fraction like "1/2". */
export function parseQuantity(value: unknown): number;
/** The canonical code of a unit, however the shopkeeper wrote it: "kgs" → "kg". */
export function normaliseUnitCode(code: unknown): string;
/**
 * Is this the unit stock is counted in for the kind — the kilogram of a weight
 * product, the litre of a volume product, the piece of a count product?
 */
export function isStockUnit(kind: unknown, code: unknown): boolean;
export function convertToBase(kind: unknown, quantity: unknown, code: unknown, options?: { baseQuantity?: unknown }): Decimal;
export function formatStock(kind: unknown, baseQuantity: unknown, options?: { packageName?: string | null; packageQuantity?: unknown }): string;
