const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  MEASUREMENT_KINDS, measurementKind, baseUnitForKind, kindForUnitCode, unitsForKind,
  unitForCode, isPackagingUnit, baseUnitsPerUnit, measuredUnitsForKind, packagingUnitsForKind,
  priceUnitForKind, priceUnitsForKind, convertToBase, formatStock, reanchorPrice, salePrice,
  stockUnitForKind, stockToBase, baseToStock, parseQuantity, normaliseUnitCode, isStockUnit,
} = require('./measurement');

test('every kind has one base unit and fixed conversions', () => {
  assert.deepEqual(MEASUREMENT_KINDS, ['COUNT', 'WEIGHT', 'VOLUME']);
  assert.equal(baseUnitForKind('COUNT'), 'pcs');
  assert.equal(baseUnitForKind('WEIGHT'), 'g');
  assert.equal(baseUnitForKind('VOLUME'), 'ml');
  assert.equal(baseUnitsPerUnit('WEIGHT', 'kg').toString(), '1000');
  assert.equal(baseUnitsPerUnit('WEIGHT', 'g').toString(), '1');
  assert.equal(baseUnitsPerUnit('VOLUME', 'L').toString(), '1000');
  assert.equal(baseUnitsPerUnit('VOLUME', 'ml').toString(), '1');
  assert.equal(baseUnitsPerUnit('COUNT', 'pcs').toString(), '1');
  assert.equal(baseUnitsPerUnit('COUNT', 'doz').toString(), '12');
});

test('packaging units have no fixed size', () => {
  assert.equal(baseUnitsPerUnit('WEIGHT', 'sack'), null);
  assert.equal(baseUnitsPerUnit('VOLUME', 'jerrycan'), null);
  assert.equal(isPackagingUnit('WEIGHT', 'sack'), true);
  assert.equal(isPackagingUnit('WEIGHT', 'kg'), false);
  assert.deepEqual(packagingUnitsForKind('VOLUME').map(u => u.code), ['jerrycan', 'drum', 'ctn']);
  assert.deepEqual(measuredUnitsForKind('WEIGHT').map(u => u.code), ['g', 'kg']);
});

test('kinds are read from unit codes when a product has no explicit kind', () => {
  assert.equal(kindForUnitCode('kg'), 'WEIGHT');
  assert.equal(kindForUnitCode('G'), 'WEIGHT');
  assert.equal(kindForUnitCode('ml'), 'VOLUME');
  assert.equal(kindForUnitCode('L'), 'VOLUME');
  assert.equal(kindForUnitCode('pcs'), 'COUNT');
  assert.equal(measurementKind('weight'), 'WEIGHT');
  assert.equal(measurementKind('nonsense'), 'COUNT');
  assert.equal(measurementKind(undefined), 'COUNT');
});

test('amounts convert into the smallest unit of the kind', () => {
  assert.equal(convertToBase('WEIGHT', 1, 'kg').toString(), '1000');
  assert.equal(convertToBase('WEIGHT', 1.5, 'kg').toString(), '1500');
  assert.equal(convertToBase('VOLUME', 0.75, 'L').toString(), '750');
  assert.equal(convertToBase('WEIGHT', 2, 'sack', { baseQuantity: 50000 }).toString(), '100000');
  assert.throws(() => convertToBase('WEIGHT', 2, 'sack'), /Set how many base units/);
  assert.throws(() => convertToBase('WEIGHT', 1, 'L'), /not a weight unit/);
});

test('prices are entered in the unit a shopkeeper thinks in', () => {
  assert.equal(priceUnitForKind('COUNT'), 'pcs');
  assert.equal(priceUnitForKind('WEIGHT'), 'kg');
  assert.equal(priceUnitForKind('VOLUME'), 'L');
  assert.deepEqual(priceUnitsForKind('WEIGHT').map(u => u.code), ['kg', 'g']);
  assert.deepEqual(priceUnitsForKind('VOLUME').map(u => u.code), ['L', 'ml']);
});

test('stock reads the way a shopkeeper says it', () => {
  assert.equal(formatStock('WEIGHT', 114500, { packageName: 'Sack', packageQuantity: 50000 }), '2 Sacks + 14.5 kg');
  assert.equal(formatStock('WEIGHT', 100000, { packageName: 'Sack', packageQuantity: 50000 }), '2 Sacks');
  assert.equal(formatStock('WEIGHT', 50000, { packageName: 'Sack', packageQuantity: 50000 }), '1 Sack');
  assert.equal(formatStock('VOLUME', 35000), '35 L');
  assert.equal(formatStock('COUNT', 480), '480 pcs');
  assert.equal(formatStock('WEIGHT', 14500), '14.5 kg');
});

test('unit lookups are case insensitive and safe', () => {
  assert.equal(unitForCode('WEIGHT', 'KG').code, 'kg');
  assert.equal(unitForCode('WEIGHT', 'sack').label, 'Sack');
  assert.equal(unitForCode('WEIGHT', 'unknown'), null);
  assert.equal(unitsForKind('COUNT').length, 4);
});

// The price is kept per BASE unit — per piece, per gram, per millilitre —
// so a weight product priced at $0.0009 a gram is $0.90 a kilo. Changing the
// measurement kind changes that base unit, and without re-anchoring the
// price a "$1" typed for a piece silently becomes "$1 a gram": a kilo costs
// a thousand times more.
test('changing the measurement kind keeps the price worth the same', () => {
  // The number the shopkeeper sees must not move: displayed = price x the
  // factor of the unit it is shown in.
  const shown = (price, kind, unit) => price * Number(baseUnitsPerUnit(kind, unit));
  const reanchored = (price, fromKind, fromUnit, toKind, toUnit) => {
    const next = reanchorPrice(price, fromKind, fromUnit, toKind, toUnit);
    return { next, shown: shown(next, toKind, toUnit) };
  };

  // "$1 a piece" becomes "$1 a kilogram", not "$1 a gram".
  assert.equal(shown(reanchored(1, 'COUNT', 'pcs', 'WEIGHT', 'kg').next, 'WEIGHT', 'kg'), 1);
  assert.equal(reanchored(1, 'COUNT', 'pcs', 'WEIGHT', 'kg').next, 0.001);
  assert.equal(shown(reanchored(1, 'COUNT', 'pcs', 'VOLUME', 'L').next, 'VOLUME', 'L'), 1);
  // And back again: "$0.90 a kilo" becomes "$0.90 a piece".
  assert.equal(shown(reanchored(0.0009, 'WEIGHT', 'kg', 'COUNT', 'pcs').next, 'COUNT', 'pcs'), 0.9);
  // The same kind keeps the number exactly.
  assert.equal(reanchored(0.5, 'WEIGHT', 'kg', 'WEIGHT', 'kg').next, 0.5);
  // Nothing in, nothing out.
  assert.equal(reanchorPrice(0, 'COUNT', 'pcs', 'WEIGHT', 'kg'), 0);
  assert.equal(reanchorPrice(null, 'COUNT', 'pcs', 'WEIGHT', 'kg'), 0);
});

test('a re-anchored price still fits the six decimals a price may have', () => {
  // $0.0009 a gram re-anchored to a per-kilo entry is $0.0000009 a gram,
  // which the price rules cannot store — it rounds to the nearest value
  // that can be saved rather than failing the save.
  assert.equal(reanchorPrice(0.0009, 'WEIGHT', 'g', 'WEIGHT', 'kg'), 0.000001);
  assert.equal(reanchorPrice(0.0009, 'WEIGHT', 'g', 'WEIGHT', 'kg').toString().split('.')[1].length, 6);
});

test('the price a shopkeeper sees is the price they sell at', () => {
  // Sokor: $0.0009 a gram is $0.90 a kilogram.
  assert.deepEqual(salePrice({ sellingPrice: '0.0009', measurementKind: 'WEIGHT' }), {
    amount: 0.9, unitCode: 'kg', unitLabel: 'Kilogram',
  });
  // A count product is priced per piece — unchanged.
  assert.deepEqual(salePrice({ sellingPrice: '2.50', measurementKind: 'COUNT' }), {
    amount: 2.5, unitCode: 'pcs', unitLabel: 'Piece',
  });
  // A volume product is priced per litre.
  assert.deepEqual(salePrice({ sellingPrice: '0.003', measurementKind: 'VOLUME' }), {
    amount: 3, unitCode: 'L', unitLabel: 'Litre',
  });
  // No price, no crash.
  assert.equal(salePrice({ sellingPrice: null, measurementKind: 'WEIGHT' }).amount, 0);
  assert.equal(salePrice(null).amount, 0);
});

test('the kilogram keeps its own price instead of being scaled a thousand times', () => {
  // Sugar: $0.80 a kilogram cost, $1.00 a kilogram sell. The product's own
  // price is kept per BASE unit ($0.001 a gram), and the kilogram carries
  // its own price of $1.00 — the price of ONE kilogram.
  const sugar = {
    measurementKind: 'WEIGHT',
    sellingPrice: '0.001',
    costPrice: '0.0008',
    units: [
      { name: 'Gram', abbreviation: 'g', unitCode: 'g', isBaseUnit: true, baseUnitQty: '1', sellingPrice: '0.001', costPrice: '0.0008' },
      { name: 'Kilogram', abbreviation: 'kg', unitCode: 'kg', isBaseUnit: false, baseUnitQty: '1000', sellingPrice: '1', costPrice: '0.8' },
    ],
  };
  // $1.00 a kilogram — not $1 000 a kilogram.
  assert.deepEqual(salePrice(sugar), { amount: 1, unitCode: 'kg', unitLabel: 'Kilogram' });

  // The same for a litre: $2.50 a litre, not $2 500 a litre.
  const oil = {
    measurementKind: 'VOLUME',
    sellingPrice: '0.0025',
    units: [
      { name: 'Millilitre', abbreviation: 'ml', unitCode: 'ml', isBaseUnit: true, baseUnitQty: '1', sellingPrice: '0.0025' },
      { name: 'Litre', abbreviation: 'L', unitCode: 'L', isBaseUnit: false, baseUnitQty: '1000', sellingPrice: '2.5' },
    ],
  };
  assert.deepEqual(salePrice(oil), { amount: 2.5, unitCode: 'L', unitLabel: 'Litre' });

  // A kilogram that carries no price of its own is still priced from the
  // product's per-gram price.
  const noOwnPrice = {
    measurementKind: 'WEIGHT',
    sellingPrice: '0.001',
    units: [
      { name: 'Gram', abbreviation: 'g', unitCode: 'g', isBaseUnit: true, baseUnitQty: '1', sellingPrice: '0.001' },
      { name: 'Kilogram', abbreviation: 'kg', unitCode: 'kg', isBaseUnit: false, baseUnitQty: '1000', sellingPrice: null },
    ],
  };
  assert.equal(salePrice(noOwnPrice).amount, 1);

  // A count product is still priced per piece, from its base unit.
  const counted = {
    measurementKind: 'COUNT',
    sellingPrice: '2.5',
    units: [
      { name: 'Piece', abbreviation: 'pcs', unitCode: 'pcs', isBaseUnit: true, baseUnitQty: '1', sellingPrice: '2.5' },
      { name: 'Carton', abbreviation: 'ctn', unitCode: 'ctn', isBaseUnit: false, baseUnitQty: '24', sellingPrice: '60' },
    ],
  };
  assert.equal(salePrice(counted).amount, 2.5);
});

test('stock is sized and counted in the unit a shopkeeper thinks in', () => {
  assert.equal(stockUnitForKind('COUNT').code, 'pcs');
  assert.equal(stockUnitForKind('WEIGHT').code, 'kg');
  assert.equal(stockUnitForKind('WEIGHT').label, 'Kilogram');
  assert.equal(stockUnitForKind('VOLUME').code, 'L');
  assert.equal(stockUnitForKind('VOLUME').label, 'Litre');

  assert.equal(stockToBase('WEIGHT', 1), 1000, 'a kilogram is a thousand grams');
  assert.equal(stockToBase('VOLUME', 2.5), 2500, 'two and a half litres');
  assert.equal(stockToBase('COUNT', 3), 3, 'pieces are the base unit');
  assert.equal(baseToStock('WEIGHT', 500), 0.5, 'half a kilogram');
  assert.equal(baseToStock('WEIGHT', 125), 0.125, 'an eighth of a kilogram');
  assert.equal(baseToStock('VOLUME', 1000), 1);
  assert.equal(baseToStock('COUNT', 7), 7);
});

test('a cashier can type a fraction', () => {
  assert.equal(parseQuantity('1/2'), 0.5);
  assert.equal(parseQuantity('1/4'), 0.25);
  assert.equal(parseQuantity('1/8'), 0.125);
  assert.equal(parseQuantity('3/4'), 0.75);
  assert.equal(parseQuantity('0.5'), 0.5);
  assert.equal(parseQuantity('2'), 2);
  assert.equal(parseQuantity(''), 0);
  assert.equal(parseQuantity('abc'), 0);
});

test('the same unit is recognised however the shopkeeper writes it', () => {
  assert.equal(normaliseUnitCode('kgs'), 'kg');
  assert.equal(normaliseUnitCode('Kilogram'), 'kg');
  assert.equal(normaliseUnitCode('litre'), 'L');
  assert.equal(normaliseUnitCode('pcs'), 'pcs');
  assert.equal(isStockUnit('WEIGHT', 'kg'), true);
  assert.equal(isStockUnit('WEIGHT', 'Kgs'), true);
  assert.equal(isStockUnit('WEIGHT', 'g'), false);
  assert.equal(isStockUnit('VOLUME', 'Litre'), true);
  assert.equal(isStockUnit('VOLUME', 'ml'), false);
  assert.equal(isStockUnit('COUNT', 'pcs'), true);
});
