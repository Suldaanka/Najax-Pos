const Decimal = require('decimal.js');

// Single source of truth for measurement kinds, base units and fixed conversions.
//
// Every product has exactly ONE measurement kind and its stock is always kept in
// the smallest base unit of that kind:
//
//   COUNT  -> piece (pcs)
//   WEIGHT -> gram (g)
//   VOLUME -> millilitre (ml)
//
// Packaging units (box, carton, sack, bag, jerrycan, drum, ...) are NOT fixed:
// each product declares how many base units one package holds.

const MEASUREMENT_KINDS = ['COUNT', 'WEIGHT', 'VOLUME'];

const KIND_CONFIG = {
  COUNT: { kind: 'COUNT', baseUnit: 'pcs', baseLabel: 'Piece', baseLabelPlural: 'pieces' },
  WEIGHT: { kind: 'WEIGHT', baseUnit: 'g', baseLabel: 'Gram', baseLabelPlural: 'grams' },
  VOLUME: { kind: 'VOLUME', baseUnit: 'ml', baseLabel: 'Millilitre', baseLabelPlural: 'millilitres' },
};

// Units whose size is fixed by convention. `factor` is how many base units one
// of the unit holds. Only these are converted automatically; packaging units
// are sized per product.
const UNITS_BY_KIND = {
  COUNT: [
    { code: 'pcs', label: 'Piece', factor: 1 },
    { code: 'doz', label: 'Dozen', factor: 12 },
    { code: 'box', label: 'Box', packaging: true },
    { code: 'ctn', label: 'Carton', packaging: true },
  ],
  WEIGHT: [
    { code: 'g', label: 'Gram', factor: 1 },
    { code: 'kg', label: 'Kilogram', factor: 1000 },
    { code: 'sack', label: 'Sack', packaging: true },
    { code: 'bag', label: 'Bag', packaging: true },
  ],
  VOLUME: [
    { code: 'ml', label: 'Millilitre', factor: 1 },
    { code: 'L', label: 'Litre', factor: 1000 },
    { code: 'jerrycan', label: 'Jerrycan', packaging: true },
    { code: 'drum', label: 'Drum', packaging: true },
    { code: 'ctn', label: 'Carton', packaging: true },
  ],
};

// The unit a price is naturally entered in: per piece, per kilogram, per litre.
const PRICE_UNIT_BY_KIND = {
  COUNT: 'pcs',
  WEIGHT: 'kg',
  VOLUME: 'L',
};

// The ways a shopkeeper writes the same unit: "kg", "kgs", "Kilo" and
// "Kilogram" all mean the same thing.
const UNIT_ALIASES = {
  g: 'g', gram: 'g', grams: 'g', gr: 'g', gm: 'g',
  kg: 'kg', kgs: 'kg', kilo: 'kg', kilos: 'kg', kilogram: 'kg', kilograms: 'kg',
  ml: 'ml', millilitre: 'ml', millilitres: 'ml', milliliter: 'ml', milliliters: 'ml',
  l: 'L', lt: 'L', ltr: 'L', lts: 'L', litre: 'L', litres: 'L', liter: 'L', liters: 'L',
  pcs: 'pcs', pc: 'pcs', piece: 'pcs', pieces: 'pcs',
};

// The unit stock is read in: pieces, kilograms or litres.
const SENSIBLE_UNIT_BY_KIND = {
  COUNT: 'pcs',
  WEIGHT: 'kg',
  VOLUME: 'L',
};

const dec = value => (value === null || value === undefined || value === '' ? new Decimal(0) : new Decimal(String(value)));

function measurementKind(value) {
  const kind = String(value || '').trim().toUpperCase();
  return MEASUREMENT_KINDS.includes(kind) ? kind : 'COUNT';
}

function baseUnitForKind(kind) {
  return KIND_CONFIG[measurementKind(kind)].baseUnit;
}

// The base unit of a kind: its code and its label ("g" / "Gram").
function baseUnitConfig(kind) {
  const resolved = measurementKind(kind);
  const code = KIND_CONFIG[resolved].baseUnit;
  const unit = UNITS_BY_KIND[resolved].find(u => u.code === code);
  return { code, label: unit?.label || KIND_CONFIG[resolved].baseLabel };
}

// Best-effort kind for a bare unit code. Used when migrating rows that predate
// product-level measurement kinds.
function kindForUnitCode(code) {
  const token = String(code || '').trim().toLowerCase();
  if (['g', 'gr', 'gm', 'gram', 'grams', 'kg', 'kgs', 'kilo', 'kilos', 'kilogram', 'kilograms'].includes(token)) return 'WEIGHT';
  if (['ml', 'millilitre', 'millilitres', 'milliliter', 'milliliters', 'l', 'lt', 'ltr', 'lts', 'litre', 'litres', 'liter', 'liters'].includes(token)) return 'VOLUME';
  return 'COUNT';
}

function unitsForKind(kind) {
  return UNITS_BY_KIND[measurementKind(kind)].map(unit => ({ ...unit }));
}

function unitForCode(kind, code) {
  const token = String(code || '').trim().toLowerCase();
  const match = UNITS_BY_KIND[measurementKind(kind)].find(unit => unit.code.toLowerCase() === token);
  return match ? { ...match } : null;
}

function isPackagingUnit(kind, code) {
  const unit = unitForCode(kind, code);
  return !!unit?.packaging;
}

// How many base units one of `code` holds, or null when the unit is a
// package whose size the product defines.
function baseUnitsPerUnit(kind, code) {
  const unit = unitForCode(kind, code);
  if (!unit || unit.packaging) return null;
  return new Decimal(unit.factor);
}

// Units a cashier may type a loose amount in (g/kg for weight, ml/L for volume).
function measuredUnitsForKind(kind) {
  return unitsForKind(kind).filter(unit => !unit.packaging);
}

function packagingUnitsForKind(kind) {
  return unitsForKind(kind).filter(unit => unit.packaging);
}

function priceUnitForKind(kind) {
  return PRICE_UNIT_BY_KIND[measurementKind(kind)];
}

// The units prices are naturally entered in for the given kind, largest first.
function priceUnitsForKind(kind) {
  const config = measuredUnitsForKind(kind);
  return config.filter(unit => unit.factor > 1).concat(config.filter(unit => unit.factor === 1));
}

// Keep the price the shopkeeper typed worth the same amount when the
// measurement kind changes.
//
// The price is stored per BASE unit — per piece, per gram, per millilitre.
// Changing the kind changes that base unit, so a "$1" typed for a piece
// would silently become "$1 a gram" and a kilo would cost a thousand times
// more. This re-anchors the price so the number on screen stays the number
// they typed, just understood in the new unit.
function reanchorPrice(price, fromKind, fromUnit, toKind, toUnit) {
  const fromFactor = baseUnitsPerUnit(fromKind, fromUnit) || new Decimal(1);
  const toFactor = baseUnitsPerUnit(toKind, toUnit) || new Decimal(1);
  const shown = new Decimal(price === null || price === undefined || price === '' ? 0 : String(price)).times(fromFactor);
  return shown.div(toFactor).toDecimalPlaces(6).toNumber();
}

// The price a shopkeeper thinks in: per kilogram for a weight product, per
// litre for a volume product, per piece for a count product.
//
// The price is kept per BASE unit, so a weight product priced at $0.0009 a
// gram is $0.90 a kilo. Showing the raw stored number would read
// "$0.0009" on a product card while the till charges $0.90 — so both the
// server and the browser use this to talk about the same price.
function salePrice(product) {
  const kind = measurementKind(product && (product.measurementKind || product.quantityKind));
  const unitCode = priceUnitForKind(kind);
  const factor = baseUnitsPerUnit(kind, unitCode) || new Decimal(1);
  // The price of the unit the shop actually sells in. A kilogram can carry
  // its own price, set by hand, which is not the gram price times a thousand
  // — showing the derived number would not match what the till charges.
  const units = (product && product.units) || [];
  const row = units.find(u => isStockUnit(kind, u.unitCode) || isStockUnit(kind, u.abbreviation));
  // The kilogram's own price is already the price of one kilogram — it must
  // NOT be scaled up again. Only the product's price, which is kept per BASE
  // unit (per gram, per millilitre), has to be scaled to the unit the shop
  // sells in. Scaling the kilogram's own price would show $1 a kilo as
  // $1 000 a kilo.
  const own = row && row.sellingPrice !== null && row.sellingPrice !== undefined && row.sellingPrice !== ''
    ? new Decimal(String(row.sellingPrice))
    : null;
  const stored = product && product.sellingPrice !== null && product.sellingPrice !== undefined && product.sellingPrice !== ''
    ? new Decimal(String(product.sellingPrice))
    : new Decimal(0);
  const price = own ? own : stored.times(factor);
  const unit = unitForCode(kind, unitCode);
  return {
    amount: price.toDecimalPlaces(6).toNumber(),
    unitCode,
    unitLabel: unit ? unit.label : baseUnitConfig(kind).label,
  };
}

// The unit a shopkeeper sizes and counts stock in when setting a product
// up: pieces, kilograms, litres.
//
// The database keeps counting in the BASE unit — grams, millilitres — so a
// product form that speaks kilograms has to convert on the way in and out.
// Grams and millilitres belong at the till, where a cashier splits a kilo
// into 500 g; they do not belong on the form that sets the product up.
function stockUnitForKind(kind) {
  const resolved = measurementKind(kind);
  const code = SENSIBLE_UNIT_BY_KIND[resolved];
  const unit = unitForCode(resolved, code);
  if (unit) return unit;
  const base = baseUnitConfig(resolved);
  return { code: base.code, label: base.label, factor: 1 };
}

// An amount in the stock unit (kg, L, pcs) expressed in base units (g, ml, pcs).
function stockToBase(kind, value) {
  const factor = new Decimal(stockUnitForKind(kind).factor || 1);
  return dec(value).times(factor).toDecimalPlaces(6).toNumber();
}

// An amount in base units (g, ml, pcs) expressed in the stock unit (kg, L, pcs).
function baseToStock(kind, value) {
  const factor = new Decimal(stockUnitForKind(kind).factor || 1);
  if (!factor.gt(0)) return 0;
  return dec(value).div(factor).toDecimalPlaces(6).toNumber();
}

// The canonical code of a unit, however the shopkeeper wrote it.
function normaliseUnitCode(code) {
  const token = String(code || '').trim().toLowerCase();
  return UNIT_ALIASES[token] || token;
}

// Is this the unit stock is counted in for the kind — the kilogram of a weight
// product, the litre of a volume product, the piece of a count product?
function isStockUnit(kind, code) {
  const resolved = measurementKind(kind);
  const stock = stockUnitForKind(resolved);
  const token = normaliseUnitCode(code);
  if (!token) return false;
  return token === normaliseUnitCode(stock.code);
}

// A quantity the cashier typed: "2", "0.5" or a fraction like "1/2".
// Anything that is not a number reads as zero — an empty till input is
// nothing, not a crash.
function parseQuantity(value) {
  const text = String(value === null || value === undefined ? '' : value).trim();
  if (!text) return 0;
  const fraction = text.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
  if (fraction) {
    const denominator = Number(fraction[2]);
    if (!denominator) return 0;
    return Number(fraction[1]) / denominator;
  }
  const amount = Number(text);
  return Number.isFinite(amount) ? amount : 0;
}

// Convert an amount expressed in `code` into base units.
// Packaging units need `options.baseQuantity` — the product-declared size of
// one package in base units.
function convertToBase(kind, quantity, code, options = {}) {
  const resolvedKind = measurementKind(kind);
  const quantityValue = dec(quantity);
  const unit = unitForCode(resolvedKind, code);
  if (!unit) throw new Error(`"${code}" is not a ${resolvedKind.toLowerCase()} unit`);
  let factor;
  if (unit.packaging) {
    if (options.baseQuantity === undefined || options.baseQuantity === null || options.baseQuantity === '') {
      throw new Error(`Set how many base units one ${unit.label.toLowerCase()} holds`);
    }
    factor = dec(options.baseQuantity);
  } else {
    factor = new Decimal(unit.factor);
  }
  if (!factor.gt(0)) throw new Error('Unit size must be positive');
  return quantityValue.times(factor);
}

// A readable stock breakdown: "2 sacks + 14.5 kg", "35 L", "480 pcs".
function formatStock(kind, baseQuantity, options = {}) {
  const resolvedKind = measurementKind(kind);
  const total = dec(baseQuantity);
  const packageName = options.packageName;
  const packageQuantity = options.packageQuantity;
  const sensible = sensibleUnit(resolvedKind);
  if (packageName && packageQuantity !== undefined && packageQuantity !== null && packageQuantity !== '') {
    const factor = dec(packageQuantity);
    if (factor.gt(0)) {
      const whole = total.div(factor).floor();
      if (whole.gt(0)) {
        const remainder = total.minus(whole.times(factor));
        const label = whole.eq(1) ? packageName : `${packageName}s`;
        return remainder.isZero() ? `${whole.toString()} ${label}` : `${whole.toString()} ${label} + ${formatSensible(resolvedKind, remainder, sensible)}`;
      }
    }
  }
  return formatSensible(resolvedKind, total, sensible);
}

function sensibleUnit(kind) {
  const code = SENSIBLE_UNIT_BY_KIND[measurementKind(kind)];
  return unitForCode(kind, code) || measuredUnitsForKind(kind)[0];
}

function formatSensible(kind, value, unit) {
  const total = dec(value);
  const factor = new Decimal(unit.factor);
  if (factor.eq(1)) return `${trim(total)} ${unit.code}`;
  const scaled = total.div(factor);
  return `${trim(scaled)} ${unit.code}`;
}

function trim(value) {
  const result = dec(value);
  return result.isInteger() ? result.toString() : result.toDecimalPlaces(3, Decimal.ROUND_HALF_UP).toString();
}

module.exports = {
  MEASUREMENT_KINDS,
  KIND_CONFIG,
  UNITS_BY_KIND,
  measurementKind,
  baseUnitForKind,
  baseUnitConfig,
  kindForUnitCode,
  unitsForKind,
  unitForCode,
  isPackagingUnit,
  baseUnitsPerUnit,
  measuredUnitsForKind,
  packagingUnitsForKind,
  priceUnitForKind,
  priceUnitsForKind,
  reanchorPrice,
  salePrice,
  stockUnitForKind,
  stockToBase,
  baseToStock,
  normaliseUnitCode,
  isStockUnit,
  parseQuantity,
  convertToBase,
  formatStock,
};
