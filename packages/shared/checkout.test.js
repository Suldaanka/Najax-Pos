// Weight-based selling: the conversion and the price of every quick weight
// button, exactly as the till uses them.
//
// The database keeps the smallest unit (gram, millilitre, piece) and every
// selling unit carries its own price. A kilogram of a product priced at
// $1,000 a kilo is 1,000 grams and costs $1,000; half of it is 500 grams and
// costs $500.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  resolveUnitDrafts, quantityToBase, toBaseQuantity, saleLine, configuredPrice,
  baseUnitDraft, resolveProductUnit, resolveSaleUnit, measuredQuantityPresets,
  quickSellTarget, defaultSellingUnit, allowsFraction, validateQuantity,
  stockAfterSale, productUnitLabel, unitSellingPrice, sellingUnitOptions,
  looseUnitOptions, convertLineToUnit,
} = require('./unit-policy');

// SOKOR: $1,000 a kilogram, sold by the kilogram.
const sokor = () => {
  const units = resolveUnitDrafts(baseUnitDraft('WEIGHT', { costPrice: '1', sellingPrice: '1' }), [], { kind: 'WEIGHT' });
  const product = { units, measurementKind: 'WEIGHT', baseUnit: 'g', sellingPrice: '1' };
  const kilo = units.find(u => u.name === 'Kilogram');
  return { product, units, kilo };
};

// The kilogram of SOKOR is worth $1,000.
const kiloPrice = (kilo) => Number(configuredPrice(kilo).toString());

test('weight conversion: 1 kg is 1000 g, 500 g is half a kilo, and so on', () => {
  const { product, kilo } = sokor();
  assert.equal(kilo.baseUnitQty, '1000');
  assert.equal(quantityToBase(product, 1, 'Kilogram').toString(), '1000');
  assert.equal(quantityToBase(product, 0.5, 'Kilogram').toString(), '500');
  assert.equal(quantityToBase(product, 0.25, 'Kilogram').toString(), '250');
  assert.equal(quantityToBase(product, 0.125, 'Kilogram').toString(), '125');
});

test('weight conversion: two of 500 g is one kilo, four of 250 g is one kilo', () => {
  const { product, kilo } = sokor();
  const baseOf = (quantity, each) => quantityToBase(product, quantity, 'Kilogram').times(each);
  assert.equal(baseOf(0.5, 2).toString(), '1000', '2 × 500 g = 1 kg');
  assert.equal(baseOf(0.25, 4).toString(), '1000', '4 × 250 g = 1 kg');
  assert.equal(baseOf(0.125, 1).toString(), '125', '1 × 125 g');
  assert.equal(baseOf(1, 1).toString(), '1000', '1 kg');
});

test('pricing: a kilogram at $1,000 is $500 for 500 g, $250 for 250 g, $125 for 125 g', () => {
  const { product, kilo } = sokor();
  assert.equal(kiloPrice(kilo), 1000);
  assert.equal(saleLine(kilo, 1).total.toString(), '1000');
  assert.equal(saleLine(kilo, 0.5).total.toString(), '500');
  assert.equal(saleLine(kilo, 0.25).total.toString(), '250');
  assert.equal(saleLine(kilo, 0.125).total.toString(), '125');
  assert.equal(saleLine(kilo, 0.5, 0).total.times(2).toString(), '1000', '2 × 500 g');
  assert.equal(saleLine(kilo, 0.25, 0).total.times(4).toString(), '1000', '4 × 250 g');
});

test('the quick weight buttons sell the amount they name', () => {
  const { product, kilo } = sokor();
  const presets = measuredQuantityPresets(kilo);
  assert.deepEqual(presets.map(p => p.label), ['1 kg', '500 g', '250 g', '125 g']);
  assert.deepEqual(presets.map(p => p.value), [1, 0.5, 0.25, 0.125]);
  assert.deepEqual(presets.map(p => p.baseQty), [1000, 500, 250, 125]);
  for (const preset of presets) {
    const target = quickSellTarget(product, kilo, preset);
    assert.equal(target.quantity, preset.value);
    assert.equal(target.unit.name, 'Kilogram');
    // The amount that leaves the shelf is what the button promises.
    assert.equal(toBaseQuantity(product, target.unit, target.quantity).toString(), String(preset.baseQty));
  }
});

test('a configured weight unit is used when it holds exactly that amount', () => {
  const units = resolveUnitDrafts(baseUnitDraft('WEIGHT', { costPrice: '1', sellingPrice: '1' }), [
    { name: '500 g', abbreviation: '500g', unitCode: '500g', quantity: 1, baseQuantity: '500', priceMode: 'AUTO' },
  ], { kind: 'WEIGHT' });
  const product = { units, measurementKind: 'WEIGHT', baseUnit: 'g', sellingPrice: '1' };
  const kilo = units.find(u => u.name === 'Kilogram');
  const half = units.find(u => u.name === '500 g');

  assert.equal(half.baseUnitQty, '500');
  assert.equal(configuredPrice(half).toString(), '500', 'half a kilo of a $1,000 kilo is $500');
  assert.equal(saleLine(half, 1).total.toString(), '500');
  assert.equal(saleLine(half, 2).total.toString(), '1000', 'two of them is a kilo');

  const target = quickSellTarget(product, kilo, measuredQuantityPresets(kilo)[1]);
  assert.equal(target.unit.name, '500 g', 'the product has that unit, so it is the one sold');
  assert.equal(target.quantity, 1);
  assert.equal(toBaseQuantity(product, target.unit, target.quantity).toString(), '500');
});

test('a litre and a millilitre convert the same way', () => {
  const units = resolveUnitDrafts(baseUnitDraft('VOLUME', { costPrice: '0.002', sellingPrice: '0.003' }), [], { kind: 'VOLUME' });
  const product = { units, measurementKind: 'VOLUME', baseUnit: 'ml' };
  const litre = units.find(u => u.name === 'Litre');
  assert.equal(litre.baseUnitQty, '1000');
  assert.equal(quantityToBase(product, 1, 'Litre').toString(), '1000');
  assert.equal(quantityToBase(product, 0.5, 'Litre').toString(), '500');
  assert.deepEqual(measuredQuantityPresets(litre).map(p => p.label), ['1 L', '500 ml', '250 ml', '125 ml']);
});

test('a package is counted in whole packages, a measured unit in fractions', () => {
  const units = resolveUnitDrafts(baseUnitDraft('WEIGHT', { costPrice: '0.03', sellingPrice: '0.05' }), [
    { name: 'Sack', abbreviation: 'sack', unitCode: 'sack', isPackaging: true, baseQuantity: '50000', priceMode: 'AUTO' },
  ], { kind: 'WEIGHT' });
  const product = { units, measurementKind: 'WEIGHT', baseUnit: 'g' };
  const sack = units.find(u => u.name === 'Sack');
  const kilo = units.find(u => u.name === 'Kilogram');

  assert.equal(sack.baseUnitQty, '50000');
  assert.equal(allowsFraction(sack), false, 'half a sack is not a thing');
  assert.equal(allowsFraction(kilo), true, 'half a kilo is');
  assert.throws(() => validateQuantity(0.5, sack), /whole/i);
  assert.equal(quantityToBase(product, 2, 'Sack').toString(), '100000');
  assert.equal(quantityToBase(product, 0.5, 'Kilogram').toString(), '500');
});

test('a loose amount typed at the till is priced and converted like a unit', () => {
  const { product, kilo } = sokor();
  const loose = resolveSaleUnit(product, 'kg');
  assert.equal(loose.baseUnitQty, '1000');
  assert.equal(configuredPrice(loose).toString(), '1000', 'the kilogram price');
  assert.equal(toBaseQuantity(product, loose, 0.5).toString(), '500');
  assert.equal(saleLine(loose, 0.5).total.toString(), '500');
});

test('the unit a product is sold in when nobody picks one', () => {
  const { product, kilo } = sokor();
  assert.equal(defaultSellingUnit(product).name, 'Kilogram');
  assert.equal(defaultSellingUnit(product).id, kilo.id);
});

test('a unit label shows the size the way the shop counts it', () => {
  const { units } = sokor();
  const base = units.find(u => u.isBaseUnit);
  assert.equal(productUnitLabel(units.find(u => u.name === 'Kilogram'), base), 'Kilogram (1 kg)');
});

test('the stock a sale takes is the base quantity, added up per product', () => {
  const { product, kilo } = sokor();
  const lines = [
    { productId: 'a', baseQty: toBaseQuantity(product, kilo, 0.5).toString() },
    { productId: 'a', baseQty: toBaseQuantity(product, kilo, 0.5).toString() },
    { productId: 'b', baseQty: '1000' },
  ];
  const changes = stockAfterSale(lines, { a: 5000, b: 100 });
  const a = changes.find(c => c.productId === 'a');
  const b = changes.find(c => c.productId === 'b');
  assert.equal(a.baseQty.toString(), '1000', 'two half kilos are one kilo');
  assert.equal(a.stockQuantity.toString(), '4000');
  assert.equal(a.sufficient, true);
  assert.equal(b.stockQuantity.toString(), '-900');
  assert.equal(b.sufficient, false, 'a branch without the stock must not sell it');
});
