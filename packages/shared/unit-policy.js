const Decimal = require('decimal.js');
const {
  measurementKind, baseUnitForKind, kindForUnitCode, unitsForKind, unitForCode,
  isPackagingUnit, baseUnitsPerUnit, measuredUnitsForKind, packagingUnitsForKind,
  priceUnitForKind, priceUnitsForKind, convertToBase, formatStock,
  stockUnitForKind, baseToStock, isStockUnit, normaliseUnitCode,
} = require('./measurement');

class UnitConfigurationError extends Error {}
const decimal = (value, label) => {
  if (value === null || value === undefined || value === '') throw new UnitConfigurationError(`${label} is required`);
  let result;
  try { result = new Decimal(String(value)); } catch { throw new UnitConfigurationError(`${label} must be a number`); }
  if (!result.isFinite()) throw new UnitConfigurationError(`${label} must be finite`);
  return result;
};
// Only measured weight/volume units accept fractions. A package (sack, carton,
// jerrycan) is counted in whole packages — loose grams and millilitres are
// sold through the measured units instead.
const allowsFraction = unit => ['WEIGHT', 'VOLUME'].includes(unit?.quantityKind);
function validateQuantity(value, unit, options = {}) {
  const q = decimal(value, 'Quantity');
  if ((!options.signed && q.isNegative()) || (!options.allowZero && q.isZero())) throw new UnitConfigurationError('Quantity must be positive');
  if (!allowsFraction(unit) && !q.isInteger()) {
    // The smallest unit has no smaller unit to fall back to, so do not send
    // the cashier looking for one.
    if (unit && unit.isBaseUnit) throw new UnitConfigurationError(`${unit.name || 'This unit'} is sold whole — enter a whole number`);
    throw new UnitConfigurationError(`${unit?.name || 'Countable units'} requires a whole-number quantity. Select a smaller unit instead.`);
  }
  if (q.decimalPlaces() > 6) throw new UnitConfigurationError('Measured quantities support at most 6 decimal places');
  return q;
}
function resolveProductUnit(product, key) {
  if (!product) throw new UnitConfigurationError('Product not found');
  if (product.unitConfigIssue) throw new UnitConfigurationError(`Review units for ${product.name || 'this product'}: ${product.unitConfigIssue}`);
  const units = product.units || [];
  const bases = units.filter(u => u.isBaseUnit);
  if (bases.length !== 1 || !decimal(bases[0].baseUnitQty, 'Base conversion').eq(1)) throw new UnitConfigurationError('Configure exactly one base unit with conversion 1');
  const token = String(key || '').trim().toLowerCase();
  const selected = token ? units.find(u => u.id === key || u.name.toLowerCase() === token || u.abbreviation?.toLowerCase() === token) : bases[0];
  if (!selected) throw new UnitConfigurationError('Selected unit is not configured for this product');
  if (!decimal(selected.baseUnitQty, 'Conversion').gt(0)) throw new UnitConfigurationError('Unit conversion must be positive');
  return pricedUnit(selected, bases[0]);
}
// A unit with no price of its own is priced from the base unit, the same as
// an automatic price. It must still be sellable: the server recomputes the
// price of every line, so an unpriced unit would fail the whole sale.
function pricedUnit(unit, base) {
  const own = unit && unit.sellingPrice;
  if (own !== null && own !== undefined && own !== '') {
    // A stored price can carry more decimals than the books keep (a quarter
    // spread over ninety-six pieces). It is rounded, not rejected.
    const price = new Decimal(String(own));
    if (!price.isFinite() || price.isNegative()) throw new UnitConfigurationError(`The price of ${unit.name || 'this unit'} must be a positive number`);
    return price.eq(price.toDecimalPlaces(6)) ? unit : { ...unit, sellingPrice: price.toDecimalPlaces(6).toString() };
  }
  const basePrice = roundedPrice(base.sellingPrice, `Selling price for ${base.name || 'the base unit'}`);
  const factor = new Decimal(String(unit.baseUnitQty ?? 1));
  return { ...unit, sellingPrice: basePrice.times(factor).toDecimalPlaces(6).toString(), priceMode: 'AUTO' };
}
function quantityToBase(product, value, key, options = {}) {
  const unit = resolveProductUnit(product, key);
  const q = validateQuantity(value, unit, options);
  const result = q.times(decimal(unit.baseUnitQty, 'Conversion'));
  // Validate the converted result against the base only when the source
  // unit IS the base. Sub-unit sales (e.g. 1 piece = 1/24 carton) produce
  // a fractional result that is mathematically correct and must round-trip
  // back through the base unchanged. For COUNT bases the original input
  // is already checked for integer-ness by the first validateQuantity call
  // above, so we don't repeat the check on the converted result.
  const base = product.units.find(u => u.isBaseUnit);
  if (base === unit) {
    validateQuantity(result, base, options);
  }
  return result;
}
// The unit stock is RECEIVED in — a sack of 50 kg — is not one of the
// product's selling units, but goods can be received in it. Resolving a
// receiving unit has to consider it too, otherwise picking the shop's own
// carton fails with "Selected unit is not configured for this product".
function resolveReceivingUnit(product, key) {
  if (!product) throw new UnitConfigurationError('Product not found');
  try {
    // A selling unit of the same name wins — it is a real, saved unit.
    return resolveProductUnit(product, key);
  } catch (error) {
    const purchase = purchaseUnitRow(product);
    const requested = String(key || '').trim().toLowerCase();
    if (purchase && (requested === purchase.name.toLowerCase() || requested === String(purchase.abbreviation || '').toLowerCase())) {
      if (!decimal(purchase.baseUnitQty, 'Conversion').gt(0)) throw new UnitConfigurationError('Unit conversion must be positive');
      return purchase;
    }
    // The unit the shop counts stock in — the kilogram of a weight product,
    // the litre of a volume product — is always receivable, even for a
    // product saved before that unit was part of its setup.
    const kind = productKind(product);
    if (isStockUnit(kind, requested)) {
      const stock = stockUnitRow(product);
      if (stock) return stock;
    }
    throw error;
  }
}
// The unit the shop counts stock in: the kilogram of a weight product, the
// litre of a volume product. Every weight and volume product has one — it is
// added automatically so nobody has to think in grams — but products saved
// before it existed may not have it yet, so it is derived here as well.
function stockUnitRow(product) {
  if (!product) return null;
  const kind = productKind(product);
  const stock = stockUnitForKind(kind);
  if (!stock || !(Number(stock.factor) > 1)) return null;
  const units = product.units || [];
  const existing = units.find(unit => isStockUnit(kind, unit.unitCode) || isStockUnit(kind, unit.abbreviation));
  if (existing) return existing;
  const base = units.find(unit => unit.isBaseUnit);
  const factor = new Decimal(stock.factor);
  const scaled = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const amount = new Decimal(String(value));
    if (!amount.isFinite()) return null;
    return amount.times(factor).toDecimalPlaces(6).toString();
  };
  return {
    id: `stock-${stock.code.toLowerCase()}`,
    name: stock.label,
    abbreviation: stock.code,
    unitCode: stock.code,
    baseUnitQty: factor.toString(),
    quantityKind: kind,
    isBaseUnit: false,
    priceMode: 'AUTO',
    sellingPrice: base ? scaled(base.sellingPrice) : null,
    costPrice: base ? scaled(base.costPrice) : null,
  };
}
// Convert a quantity in a resolved unit into base units. The unit may be a
// loose amount that is not one of the product's own units.
function toBaseQuantity(product, unit, value, options = {}) {
  if (!unit) throw new UnitConfigurationError('A selling unit is required');
  const units = product.units || [];
  // A saved unit is converted by its own id, so the server and the client
  // agree on the conversion. Anything else — a loose amount, a unit still
  // being drafted — is converted with the size it carries.
  const saved = units.find(u => unit.id && u.id === unit.id);
  if (saved) return quantityToBase(product, value, saved.id, options);
  const q = validateQuantity(value, unit, options);
  return q.times(decimal(unit.baseUnitQty ?? 1, 'Conversion'));
}
function configuredPrice(unit, field = 'sellingPrice') {
  const price = decimal(unit?.[field], `${field === 'costPrice' ? 'Cost' : 'Selling'} price for ${unit?.name || 'unit'}`);
  if (price.isNegative() || price.decimalPlaces() > 6) throw new UnitConfigurationError('Prices must be non-negative with at most 6 decimal places');
  return price;
}
// A price as the books can hold it: six decimal places. A price that came
// from a division — a quarter spread over ninety-six pieces — is rounded,
// not rejected: the shop must still be able to sell it.
function roundedPrice(value, label) {
  const price = decimal(value, label);
  if (price.isNegative()) throw new UnitConfigurationError('Prices must be non-negative');
  return price.toDecimalPlaces(6);
}
// The same price, rounded only when it does not already fit.
function priceForStorage(value, label) {
  const price = decimal(value, label);
  const rounded = price.toDecimalPlaces(6);
  return rounded.eq(price) ? value : rounded.toString();
}
// The price of one of a product's units: its own price when it has one,
// otherwise the price of the base unit times the conversion — the same rule
// an automatic price follows. A unit with no price of its own must still be
// sellable, or the till rejects the sale.
function unitSellingPrice(unit, base) {
  if (!unit) throw new UnitConfigurationError('A selling unit is required');
  const own = unit.sellingPrice;
  if (own !== null && own !== undefined && own !== '') return roundedPrice(own, `Selling price for ${unit.name || 'unit'}`);
  const baseUnit = base || (unit.isBaseUnit ? unit : null);
  const basePrice = baseUnit ? roundedPrice(baseUnit.sellingPrice, `Selling price for ${baseUnit.name || 'the base unit'}`) : new Decimal(0);
  const factor = new Decimal(String(unit.baseUnitQty ?? 1));
  return basePrice.times(factor).toDecimalPlaces(6);
}
// The units a cashier may sell a product in: the unit the shop counts in and
// the product's own packages — never the smaller measured unit. A gram or a
// millilitre belongs to the till's quick buttons, not to the list of units a
// product is sold in. A product with nothing else keeps its base unit.
function sellingUnitOptions(product) {
  const units = (product && product.units) || [];
  const kind = productKind(product);
  const smaller = kind === 'WEIGHT' ? ['g'] : kind === 'VOLUME' ? ['ml'] : [];
  if (!smaller.length) return units;
  const hasStockUnit = units.some(unit => isStockUnit(kind, unit.unitCode) || isStockUnit(kind, unit.abbreviation));
  if (!hasStockUnit) return units;
  return units.filter(unit => !smaller.includes(normaliseUnitCode(unit.unitCode || unit.abbreviation)));
}
// A loose amount at the till — 1.5 kg of sugar — is only offered for the unit
// the shop counts in, and only when the product has no unit of its own for it.
function looseUnitOptions(product) {
  const kind = productKind(product);
  const stock = stockUnitForKind(kind);
  if (!stock || !(Number(stock.factor) > 1)) return [];
  const units = (product && product.units) || [];
  const hasStockUnit = units.some(unit => isStockUnit(kind, unit.unitCode) || isStockUnit(kind, unit.abbreviation));
  if (hasStockUnit) return [];
  return [{ code: stock.code, label: stock.label }];
}
// Moving a cart line to another selling unit: the same goods, counted the
// new way. A unit that is only sold in whole numbers gets a whole-number
// quantity, so the line stays sellable.
function convertLineToUnit(line, unit) {
  const baseAmount = new Decimal(String(line && line.quantity !== undefined && line.quantity !== null ? line.quantity : 0))
    .times(new Decimal(String((line && line.baseUnitQty) || 1)));
  const factor = new Decimal(String((unit && unit.baseUnitQty) || 1));
  let quantity = factor.gt(0) ? baseAmount.div(factor) : new Decimal(String((line && line.quantity) || 1));
  let rounded = false;
  if (!allowsFraction(unit) && !quantity.isInteger()) {
    quantity = quantity.toDecimalPlaces(0, Decimal.ROUND_DOWN);
    rounded = true;
  }
  if (quantity.lt(1)) { quantity = new Decimal(1); rounded = true; }
  return {
    quantity: quantity.toDecimalPlaces(6).toNumber(),
    price: unitSellingPrice(unit, line && line.baseUnit).toNumber(),
    baseUnitQty: Number((unit && unit.baseUnitQty) || 1),
    rounded,
  };
}
function saleLine(unit, value, discount = 0) {
  const quantity = validateQuantity(value, unit);
  const percentage = decimal(discount, 'Discount');
  if (percentage.lt(0) || percentage.gt(100)) throw new UnitConfigurationError('Discount must be between 0 and 100');
  // The price the line is charged at: rounded to what the books keep, so the
  // browser and the server agree to the cent.
  const listPrice = roundedPrice(unit && unit.sellingPrice, `Selling price for ${unit?.name || 'unit'}`);
  const price = listPrice.times(new Decimal(1).minus(percentage.div(100))).toDecimalPlaces(6);
  return { price, listPrice, total: price.times(quantity), discountPercentage: percentage };
}
function productUnitLabel(unit, base) {
  if (unit.isBaseUnit) return unit.name;
  // The size is shown the way the shop counts it — a sack of sugar is
  // "50 kg", not "50 000 g". The product's kind decides which unit that is.
  const kind = measurementKind(base?.quantityKind || unit.quantityKind);
  const size = trimNumber(baseToStock(kind, unit.baseUnitQty));
  const stock = stockUnitForKind(kind);
  return `${unit.name} (${size} ${stock.code})`;
}

// A number without trailing zeros: 1, 0.5, 0.25.
function trimNumber(value) {
  const result = new Decimal(String(value ?? 0));
  if (!result.isFinite()) return '0';
  if (result.isInteger()) return result.toString();
  return result.toDecimalPlaces(3, Decimal.ROUND_HALF_UP).toString();
}
// ---------------------------------------------------------------------------
// Measurement kinds
// ---------------------------------------------------------------------------

// The measurement kind of a product: explicit on the product, falling back to
// the base unit's kind for rows saved before product-level kinds existed.
function productKind(product) {
  if (!product) return 'COUNT';
  if (product.measurementKind) return measurementKind(product.measurementKind);
  const base = (product.units || []).find(u => u.isBaseUnit);
  return measurementKind(base?.quantityKind);
}

// The base unit row of a product: always the smallest unit of the kind.
function baseUnitDraft(kind, values = {}) {
  const resolved = measurementKind(kind);
  const code = baseUnitForKind(resolved);
  const label = unitsForKind(resolved).find(u => u.code === code)?.label || code;
  return { name: label, abbreviation: code, baseUnitQty: 1, quantityKind: resolved, isBaseUnit: true, ...values };
}

// How many base units one of a selling unit holds.
//  - fixed units (pcs, dozen, g, kg, ml, L) come from the shared constants
//  - packaging units and custom units carry an explicit size in base units
function resolveSellingUnitSize(kind, row) {
  const resolved = measurementKind(kind);
  const code = String(row.unitCode || '').trim();
  if (!code) return null;
  const unit = unitForCode(resolved, code);
  // A unit that belongs to another measurement cannot be sold on this product.
  const otherKind = kindForUnitCode(code);
  if (otherKind !== 'COUNT' && otherKind !== resolved) {
    throw new UnitConfigurationError(`A ${resolved.toLowerCase()} product cannot use the ${code} unit`);
  }
  if (unit && !unit.packaging) {
    if (row.quantity === undefined || row.quantity === null || row.quantity === '') {
      // Rows saved before the measurement model carry their own conversion.
      return row.baseUnitQty ? { baseUnitQty: String(row.baseUnitQty), quantityKind: resolved, isPackaging: false } : null;
    }
    const quantity = decimal(row.quantity, 'Quantity');
    if (!quantity.gt(0)) throw new UnitConfigurationError('Quantity must be positive');
    return { baseUnitQty: quantity.times(new Decimal(unit.factor)).toString(), quantityKind: resolved, isPackaging: false };
  }
  // A package: a known packaging unit (sack, carton, jerrycan), or a unit the
  // shopkeeper sized by hand and marked as a package. Packages are counted in
  // whole numbers. A custom unit of the same measurement — a 500 g pack of
  // spice — is a measured unit and may be sold in fractions.
  const declared = row.baseQuantity;
  const isPackage = unit ? !!unit.packaging : (row.isPackaging === true || String(row.quantityKind || '').toUpperCase() === 'COUNT');
  if (declared === undefined || declared === null || declared === '') {
    if (row.baseUnitQty) {
      return { baseUnitQty: String(row.baseUnitQty), quantityKind: isPackage ? 'COUNT' : (row.quantityKind || resolved), isPackaging: isPackage };
    }
    throw new UnitConfigurationError(unit
      ? `Set how many ${unit.label.toLowerCase()}s one unit holds`
      : `Set how many base units one ${row.name || 'unit'} holds`);
  }
  const size = decimal(declared, 'Base units per unit');
  if (!size.gt(0)) throw new UnitConfigurationError('Base units per unit must be positive');
  // A package is always counted in whole packages.
  return { baseUnitQty: size.toString(), quantityKind: isPackage ? 'COUNT' : (row.quantityKind || resolved), isPackaging: isPackage };
}

// Resolve an acyclic per-product conversion graph, never catalogue defaults.
function resolveUnitDrafts(base, additional, options = {}) {
  const kind = measurementKind(options.kind || base.quantityKind);
  const rows = [{ ...base, baseUnitQty: '1', isBaseUnit: true }, ...additional.map(u => ({ ...u, isBaseUnit: false }))];
  const byCode = new Map(), names = new Set();
  for (const row of rows) {
    row.name = String(row.name || '').trim(); row.abbreviation = String(row.abbreviation || '').trim();
    const code = row.abbreviation.toLowerCase(), name = row.name.toLowerCase();
    if (!name || !code || byCode.has(code) || names.has(name)) throw new UnitConfigurationError('Choose a unique name and code for each product unit');
    byCode.set(code, row); names.add(name);
  }
  // A selling row that names its measurement unit carries its own size; the
  // server derives the conversion instead of trusting a client-supplied one.
  for (const row of rows) {
    if (row.isBaseUnit) continue;
    const size = resolveSellingUnitSize(kind, row);
    if (!size) continue;
    row.baseUnitQty = size.baseUnitQty;
    row.quantityKind = size.quantityKind;
    row.conversionQuantity = null;
    row.conversionUnitCode = null;
  }
  // The base unit is fixed by the measurement kind: pieces, grams or
  // millilitres. Everything else converts into it.
  const expectedBase = baseUnitForKind(kind);
  if (rows[0].abbreviation.toLowerCase() !== expectedBase.toLowerCase()) {
    throw new UnitConfigurationError(`${kind === 'WEIGHT' ? 'Weight' : kind === 'VOLUME' ? 'Volume' : 'Count'} products are measured in ${expectedBase}`);
  }
  // A weight product is sold by the kilogram and a volume product by the
  // litre. That unit is part of every such product — added automatically so
  // nobody has to think in grams or millilitres, and so goods can always be
  // received in the unit the shop counts them in.
  const stock = stockUnitForKind(kind);
  if (Number(stock.factor) > 1) {
    const covered = rows.some(row => isStockUnit(kind, row.unitCode)
      || isStockUnit(kind, row.abbreviation)
      || normaliseUnitCode(row.name) === normaliseUnitCode(stock.label));
    if (!covered) {
      rows.push({
        name: stock.label,
        abbreviation: stock.code,
        unitCode: stock.code,
        baseUnitQty: String(stock.factor),
        quantityKind: kind,
        isBaseUnit: false,
        priceMode: 'AUTO',
        conversionQuantity: null,
        conversionUnitCode: null,
      });
    }
  }
  for (const row of rows) {
    if (!row.quantityKind) row.quantityKind = kind;
    if (!['COUNT', 'WEIGHT', 'VOLUME'].includes(row.quantityKind)) throw new UnitConfigurationError('Choose Whole items, Measured weight or Measured volume for each unit');
    if (row.isBaseUnit || row.priceMode !== 'AUTO') {
      // A stored price can carry more decimals than the books keep — a quarter
      // spread over ninety-six pieces. It is rounded here, so a product saved
      // with one can still be edited and sold.
      row.sellingPrice = priceForStorage(row.sellingPrice, `Selling price for ${row.name || 'unit'}`);
      row.costPrice = priceForStorage(row.costPrice, `Cost for ${row.name || 'unit'}`);
    }
  }
  const resolving = new Set(), resolved = new Map();
  function factor(row) {
    const code = row.abbreviation.toLowerCase();
    if (resolved.has(code)) return resolved.get(code);
    if (resolving.has(code)) throw new UnitConfigurationError('Unit conversions cannot form a cycle');
    resolving.add(code);
    let result;
    if (row.isBaseUnit) result = new Decimal(1);
    else if (row.conversionUnitCode) {
      const parent = byCode.get(row.conversionUnitCode.toLowerCase());
      if (!parent) throw new UnitConfigurationError('Conversion refers to a unit not configured on this product');
      result = decimal(row.conversionQuantity, 'Conversion quantity').times(factor(parent));
    } else result = decimal(row.baseUnitQty, 'Base conversion');
    if (!result.gt(0) || result.decimalPlaces() > 6) throw new UnitConfigurationError('Conversions must be positive with at most 6 decimal places');
    // We previously forbade fractional factors when the base was COUNT.
    // That blocked the legitimate "1 ctn = 24 pcs" use case (the model
    // stores it as 1 pcs = 1/24 ctn ≈ 0.0417, which is fractional).
    // We still reject the inverse: COUNTING units cannot be split into
    // a larger COUNTING unit (a carton can't contain 1.5 cartons) — so
    // any factor that resolves through a COUNTING parent must be ≤ 1.
    resolving.delete(code); resolved.set(code, result); return result;
  }
  return rows.map(row => { const multiplier=factor(row); return { ...row, baseUnitQty:multiplier.toString(), ...(!row.isBaseUnit && row.priceMode==='AUTO' ? {costPrice:configuredPrice(rows[0],'costPrice').times(multiplier).toDecimalPlaces(6).toString(),sellingPrice:configuredPrice(rows[0]).times(multiplier).toDecimalPlaces(6).toString()} : {}) }; });
}
// The selling-unit rows a product is saved with, each carrying its OWN price:
// the kilogram of a weight product is priced per kilogram, the gram per gram.
//
// The prices are worked out from the price per BASE unit — a $1.00 a kilo
// product is $0.001 a gram and $1.00 a kilogram — so the till charges what
// the card shows. The base unit is row 0 and is NOT returned: the server
// builds that row from the product's own cost and selling price.
//
// `cost` and `price` are the prices per BASE unit. Throws when a row is
// incomplete — a package with no size yet.
function resolveSellingUnits(kind, rows, cost, price) {
  const resolved = measurementKind(kind);
  const base = baseUnitDraft(resolved, { costPrice: cost, sellingPrice: price });
  const drafts = (rows || []).map(row => ({
    ...row,
    quantityKind: row.isPackaging ? 'COUNT' : resolved,
  }));
  return resolveUnitDrafts(base, drafts, { kind }).slice(1);
}
// Stock entry is in the selected package; persisted stock/cost are in the smallest base unit.
function stockEntryToBase(base, tracking, quantity, cost, looseQuantity = 0) {
  const factor = decimal(tracking.baseUnitQty, 'Quantity per tracking unit');
  if (!factor.gt(0)) throw new UnitConfigurationError('Quantity per tracking unit must be positive');
  validateQuantity(factor, base);
  const entered = validateQuantity(quantity, tracking, { allowZero: true });
  const loose = validateQuantity(looseQuantity, base, { allowZero: true });
  const unitCost = decimal(cost, 'Tracking unit cost');
  if (unitCost.isNegative()) throw new UnitConfigurationError('Cost cannot be negative');
  const stock = entered.times(factor).plus(loose);
  validateQuantity(stock, base, { allowZero: true });
  return { stock: stock.toString(), costPrice: unitCost.div(factor).toDecimalPlaces(6).toString() };
}
// Cost of one base unit: a sack of 50 kg costing 1,500 is 0.03 per gram.
function costPerBaseUnit(unitCost, baseQuantity) {
  const cost = decimal(unitCost, 'Cost');
  if (cost.isNegative()) throw new UnitConfigurationError('Cost cannot be negative');
  const base = decimal(baseQuantity, 'Base units');
  if (!base.gt(0)) throw new UnitConfigurationError('Base units must be positive');
  return cost.div(base).toDecimalPlaces(6);
}
// Price per base unit from a price entered in a larger unit (30 per kg = 0.03 per gram).
function pricePerBaseUnit(price, unitCode, kind) {
  const amount = decimal(price, 'Price');
  if (amount.isNegative()) throw new UnitConfigurationError('Price cannot be negative');
  const factor = baseUnitsPerUnit(kind, unitCode);
  if (!factor) throw new UnitConfigurationError(`"${unitCode}" is not a fixed ${measurementKind(kind).toLowerCase()} unit`);
  return amount.div(factor).toDecimalPlaces(6);
}
// Presets only label already-configured measured units; they never infer eligibility or package sizes.
// Each preset also carries the amount it stands for in BASE units, so the cart can
// tell whether the product has a selling unit holding exactly that amount.
function measuredQuantityPresets(unit) {
  if (!allowsFraction(unit)) return [];
  const code = String(unit.unitCode || unit.abbreviation || '').trim().toLowerCase();
  const factor = decimal(unit.baseUnitQty ?? 1, 'Conversion');
  if (unit.quantityKind === 'WEIGHT' && ['kg', 'kgs'].includes(code)) {
    return [
      { label: '1 kg', value: 1, baseQty: 1000 },
      { label: '500 g', value: 0.5, baseQty: 500 },
      { label: '250 g', value: 0.25, baseQty: 250 },
      { label: '125 g', value: 0.125, baseQty: 125 },
    ];
  }
  if (unit.quantityKind === 'WEIGHT' && ['g', 'gr', 'gm'].includes(code)) {
    return [1000, 500, 250, 125].map(value => ({ label: `${value} g`, value, baseQty: value }));
  }
  if (unit.quantityKind === 'VOLUME' && ['l', 'lt', 'ltr', 'lts'].includes(code)) {
    return [
      { label: '1 L', value: 1, baseQty: 1000 },
      { label: '500 ml', value: 0.5, baseQty: 500 },
      { label: '250 ml', value: 0.25, baseQty: 250 },
      { label: '125 ml', value: 0.125, baseQty: 125 },
    ];
  }
  if (unit.quantityKind === 'VOLUME' && code === 'ml') return [1000, 500, 250, 125].map(value => ({ label: `${value} ml`, value, baseQty: value }));
  return [1, 0.5, 0.25, 0.125].map(value => ({
    label: `${value} ${unit.abbreviation || unit.name}`,
    value,
    baseQty: new Decimal(value).times(factor).toDecimalPlaces(6).toNumber(),
  }));
}
// What a quick weight button does to a cart line: which unit to sell in and
// how much of it. A product that has a selling unit holding exactly that
// amount — a "500 g" pack — is sold as that unit, one of it. Otherwise the
// amount stays a fraction of the unit already selected: half a kilogram.
function quickSellTarget(product, selectedUnit, preset) {
  const units = (product && product.units) || [];
  const amount = preset && preset.baseQty !== undefined && preset.baseQty !== null
    ? Number(preset.baseQty)
    : null;
  if (amount !== null) {
    const match = units.find(unit => {
      if (unit.isBaseUnit) return false;
      if (unit === selectedUnit) return false;
      if (unit.id && selectedUnit && selectedUnit.id && unit.id === selectedUnit.id) return false;
      if (Number(unit.baseUnitQty) !== amount) return false;
      return allowsFraction(unit);
    });
    if (match) return { unit: match, quantity: 1 };
  }
  return { unit: selectedUnit, quantity: preset ? preset.value : 1 };
}
// The unit a product is sold in when the cashier does not pick one: the unit
// the shop counts stock in — the kilogram of a weight product, the litre of a
// volume product, the piece of a count product. Falling back to the base unit
// would sell a single gram.
function defaultSellingUnit(product) {
  if (!product) return null;
  const units = product.units || [];
  const base = units.find(unit => unit.isBaseUnit);
  if (!base) return null;
  const kind = productKind(product);
  const stock = stockUnitForKind(kind);
  if (stock && Number(stock.factor) > 1) {
    const row = units.find(unit => isStockUnit(kind, unit.unitCode) || isStockUnit(kind, unit.abbreviation));
    if (row) return row;
  }
  return base;
}
// The unit a sale line is sold in: one of the product's own selling units, or
// a loose amount typed at the till — 1.5 kg of sugar, 750 ml of oil. The
// server and the browser must resolve a line the same way, so this lives here
// rather than in either of them.
function resolveSaleUnit(product, key) {
  if (!product) throw new UnitConfigurationError('Product not found');
  try {
    return resolveProductUnit(product, key);
  } catch (error) {
    try {
      return looseUnit(product, String(key || ''));
    } catch {
      throw error;
    }
  }
}
// A loose amount a cashier types at the till: 1.5 kg of sugar, 750 ml of oil.
// It is not a saved unit of the product — it is the measured unit of its kind,
// priced from the price per base unit.
function looseUnit(product, code) {
  const kind = productKind(product);
  const factor = baseUnitsPerUnit(kind, code);
  if (!factor) throw new UnitConfigurationError(`"${code}" is not a ${kind.toLowerCase()} unit`);
  const base = (product.units || []).find(u => u.isBaseUnit);
  if (!base) throw new UnitConfigurationError('Configure the units of this product first');
  const entry = unitForCode(kind, code);
  const sellingPrice = configuredPrice(base).times(factor).toDecimalPlaces(6);
  const costPrice = base.costPrice === null || base.costPrice === undefined
    ? null
    : new Decimal(String(base.costPrice)).times(factor).toDecimalPlaces(6).toString();
  return {
    id: `loose-${code}`,
    name: entry?.label || code,
    abbreviation: code,
    unitCode: code,
    baseUnitQty: factor.toString(),
    sellingPrice: sellingPrice.toString(),
    costPrice,
    quantityKind: kind,
    isBaseUnit: false,
    // A loose amount is not a saved unit of the product: it has no row to
    // point at, so it must never be stored as a product unit id.
    isLoose: true,
    priceMode: 'AUTO',
  };
}
// The unit stock is received in: a sack of 50 kg of sugar. It is a product
// field rather than a selling unit, but goods can be received in it.
function purchaseUnitRow(product) {
  if (!product || !product.purchaseUnitName || product.purchaseUnitQuantity === null || product.purchaseUnitQuantity === undefined || product.purchaseUnitQuantity === '') return null;
  const name = String(product.purchaseUnitName).trim();
  if (!name) return null;
  return {
    id: `purchase-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    name,
    abbreviation: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    unitCode: null,
    baseUnitQty: String(product.purchaseUnitQuantity),
    quantityKind: 'COUNT',
    isBaseUnit: false,
    priceMode: 'MANUAL',
  };
}
// A readable stock breakdown: "2 sacks + 14.5 kg", "35 L", "480 pcs".
function formatStockBreakdown(product, quantity) {
  const q = decimal(quantity, 'Stock');
  if (product.unitConfigIssue) return `${q} recorded · Review units`;
  const kind = productKind(product);
  const base = (product.units || []).find(unit => unit.isBaseUnit);
  let packageName = product.purchaseUnitName || null;
  let packageQuantity = product.purchaseUnitQuantity;
  // Stock counted in the kilogram or the litre is not a package on top of it —
  // "49 kg" already says everything.
  if (packageName && isStockUnit(kind, packageName)) { packageName = null; packageQuantity = null; }
  if (!packageName) {
    // Products saved before the purchase unit existed still describe their
    // stock with their largest packaging unit.
    const pack = [...(product.units || [])]
      .filter(unit => !unit.isBaseUnit && Number(unit.baseUnitQty) > 1 && (unit.isPackaging || unit.quantityKind === 'COUNT'))
      .sort((a, b) => Number(b.baseUnitQty) - Number(a.baseUnitQty))[0];
    if (pack) { packageName = pack.name; packageQuantity = pack.baseUnitQty; }
  }
  return formatStock(kind, q, { packageName, packageQuantity });
}
// The stock a sale takes off the shelf, in BASE units, and what is left of
// it. Two lines of the same product add up: a kilogram and half a kilogram
// are one and a half kilograms. The same helper answers for the product's
// overall stock and for a branch's own stock, so the two are checked with
// one rule.
function stockAfterSale(lines, stockByProduct) {
  const demand = new Map();
  for (const line of lines || []) {
    const productId = String(line && line.productId !== undefined && line.productId !== null ? line.productId : '');
    if (!productId) continue;
    const baseQty = new Decimal(String(line.baseQty ?? 0));
    demand.set(productId, (demand.get(productId) ?? new Decimal(0)).plus(baseQty));
  }
  const stock = stockByProduct || {};
  return Array.from(demand.entries()).map(([productId, baseQty]) => {
    const raw = stock instanceof Map ? stock.get(productId) : stock[productId];
    const oldStock = new Decimal(String(raw === null || raw === undefined ? 0 : raw));
    const stockQuantity = oldStock.minus(baseQty);
    return { productId, baseQty, oldStock, stockQuantity, sufficient: stockQuantity.gte(0) };
  });
}
module.exports = {
  UnitConfigurationError, allowsFraction, validateQuantity, resolveProductUnit, resolveReceivingUnit, resolveSaleUnit, quantityToBase,
  configuredPrice, unitSellingPrice, sellingUnitOptions, looseUnitOptions, convertLineToUnit,
  saleLine, productUnitLabel, resolveUnitDrafts, resolveSellingUnits, stockEntryToBase,
  measuredQuantityPresets, quickSellTarget, defaultSellingUnit, formatStockBreakdown, stockAfterSale,
  productKind, baseUnitDraft, resolveSellingUnitSize, costPerBaseUnit, pricePerBaseUnit, looseUnit, toBaseQuantity,
  purchaseUnitRow, stockUnitRow,
};
