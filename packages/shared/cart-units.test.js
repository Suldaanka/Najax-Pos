// The selling units of a cart line: what it costs when the unit changes,
// what a whole-number unit does to a quantity, and which units a product may
// be sold in at all.

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  resolveUnitDrafts, baseUnitDraft, resolveProductUnit, saleLine, configuredPrice,
  unitSellingPrice, sellingUnitOptions, looseUnitOptions, convertLineToUnit,
  validateQuantity, toBaseQuantity,
} = require('./unit-policy');

const sokor = () => {
  const units = resolveUnitDrafts(baseUnitDraft('WEIGHT', { costPrice: '1', sellingPrice: '1' }), [], { kind: 'WEIGHT' });
  const product = { units, measurementKind: 'WEIGHT', baseUnit: 'g', sellingPrice: '1' };
  const kilo = units.find(u => u.name === 'Kilogram');
  return { product, units, kilo };
};

test('a unit with no price of its own is priced from the base unit', () => {
  const units = resolveUnitDrafts(baseUnitDraft('COUNT', { costPrice: '0.25', sellingPrice: '0.5' }), [], { kind: 'COUNT' });
  const piece = units.find(u => u.isBaseUnit);
  // A dozen that was saved without a price of its own.
  const dozen = { id: 'dz', name: 'Dozen', abbreviation: 'doz', unitCode: 'doz', baseUnitQty: '12', quantityKind: 'COUNT', isBaseUnit: false, sellingPrice: null };
  const product = { units: [...units, dozen], measurementKind: 'COUNT', baseUnit: 'pcs' };

  assert.equal(unitSellingPrice(dozen, piece).toString(), '6', 'twelve pieces at half a dollar');
  // And the server resolves it with a price, so the sale does not fail.
  const resolved = resolveProductUnit(product, 'doz');
  assert.equal(configuredPrice(resolved).toString(), '6');
  assert.equal(saleLine(resolved, 2).total.toString(), '12');
});

test('switching the selling unit keeps the goods and prices them in the new unit', () => {
  const { product, kilo } = sokor();
  const gram = product.units.find(u => u.isBaseUnit);
  const line = { quantity: 1, baseUnitQty: Number(kilo.baseUnitQty), baseUnit: gram };

  const moved = convertLineToUnit(line, gram);
  assert.equal(moved.quantity, 1000, 'one kilogram is a thousand grams');
  assert.equal(moved.price, 1, 'and it is priced by the gram ($1 a gram)');

  const kiloAgain = convertLineToUnit({ quantity: moved.quantity, baseUnitQty: moved.baseUnitQty, baseUnit: gram }, kilo);
  assert.equal(kiloAgain.quantity, 1);
  assert.equal(kiloAgain.price, 1000, '$1 a gram is $1,000 a kilogram');
});

test('switching to a unit sold in whole numbers keeps the quantity whole', () => {
  const units = resolveUnitDrafts(baseUnitDraft('COUNT', { costPrice: '0.25', sellingPrice: '0.5' }), [], { kind: 'COUNT' });
  const piece = units.find(u => u.isBaseUnit);
  const carton = { id: 'ctn', name: 'Carton', abbreviation: 'ctn', unitCode: 'ctn', baseUnitQty: '96', quantityKind: 'COUNT', isBaseUnit: false, sellingPrice: '48' };
  const product = { units: [...units, carton], measurementKind: 'COUNT', baseUnit: 'pcs' };

  const moved = convertLineToUnit({ quantity: 2, baseUnitQty: 1, baseUnit: piece }, carton);
  assert.equal(Number.isInteger(moved.quantity), true, 'a carton is not sold in fractions');
  assert.equal(moved.quantity, 1, 'two pieces cannot be sold as cartons, so one carton it is');
  assert.equal(moved.price, 48);
  assert.equal(moved.rounded, true);
  // And the line is still sellable.
  assert.equal(validateQuantity(moved.quantity, carton).toString(), '1');
});

test('a carton keeps its quantity when the amount divides evenly', () => {
  const units = resolveUnitDrafts(baseUnitDraft('COUNT', { costPrice: '0.25', sellingPrice: '0.5' }), [], { kind: 'COUNT' });
  const piece = units.find(u => u.isBaseUnit);
  const carton = { id: 'ctn', name: 'Carton', abbreviation: 'ctn', unitCode: 'ctn', baseUnitQty: '96', quantityKind: 'COUNT', isBaseUnit: false, sellingPrice: '48' };
  const moved = convertLineToUnit({ quantity: 192, baseUnitQty: 1, baseUnit: piece }, carton);
  assert.equal(moved.quantity, 2, '192 pieces are two cartons');
  assert.equal(moved.rounded, false);
});

test('a price with more decimals than the books keep is rounded, not rejected', () => {
  // A quarter spread over ninety-six pieces: 0.002604166666666666666666666667
  const units = resolveUnitDrafts(baseUnitDraft('COUNT', { costPrice: '0.0023875', sellingPrice: '0.002604166666666666666666666667' }), [], { kind: 'COUNT' });
  const piece = units.find(u => u.isBaseUnit);
  assert.equal(piece.sellingPrice, '0.002604');
  const product = { units, measurementKind: 'COUNT', baseUnit: 'pcs' };

  // It can be sold, and the price the server computes is the same one.
  const resolved = resolveProductUnit(product, 'pcs');
  assert.equal(configuredPrice(resolved).toString(), '0.002604');
  assert.equal(saleLine(resolved, 96).total.toString(), '0.249984', '96 pieces at a quarter of a dollar');
  assert.equal(unitSellingPrice(piece, piece).toString(), '0.002604');
});

test('the base unit says it is sold whole instead of pointing at a smaller unit', () => {
  const piece = { name: 'Piece', quantityKind: 'COUNT', isBaseUnit: true };
  assert.throws(() => validateQuantity(0.5, piece), /sold whole/);
  const carton = { name: 'Carton', quantityKind: 'COUNT', isBaseUnit: false };
  assert.throws(() => validateQuantity(0.5, carton), /smaller unit/);
});

test('a product is not sold by the gram or the millilitre', () => {
  const { product } = sokor();
  const options = sellingUnitOptions(product);
  assert.equal(options.find(u => u.name === 'Gram'), undefined, 'the gram is not a selling unit here');
  assert.equal(options.find(u => u.name === 'Kilogram').name, 'Kilogram');
  assert.deepEqual(looseUnitOptions(product), [], 'the kilogram is a unit of its own, so no loose one is offered');

  // A product with nothing but a base unit keeps it.
  const units = resolveUnitDrafts(baseUnitDraft('WEIGHT', { costPrice: '1', sellingPrice: '1' }), [], { kind: 'WEIGHT' });
  const onlyGrams = { units: units.filter(u => u.name === 'Gram'), measurementKind: 'WEIGHT', baseUnit: 'g' };
  assert.equal(sellingUnitOptions(onlyGrams).length, 1);
  assert.deepEqual(looseUnitOptions(onlyGrams).map(o => o.code), ['kg'], 'a loose kilogram is offered instead');
});

test('a volume product is not sold by the millilitre', () => {
  const units = resolveUnitDrafts(baseUnitDraft('VOLUME', { costPrice: '0.002', sellingPrice: '0.003' }), [], { kind: 'VOLUME' });
  const product = { units, measurementKind: 'VOLUME', baseUnit: 'ml' };
  const options = sellingUnitOptions(product);
  assert.equal(options.find(u => u.name === 'Millilitre'), undefined);
  assert.equal(options.find(u => u.name === 'Litre').name, 'Litre');
});

test('the base quantity of a switched line is unchanged', () => {
  const { product, kilo } = sokor();
  const gram = product.units.find(u => u.isBaseUnit);
  const moved = convertLineToUnit({ quantity: 1, baseUnitQty: Number(kilo.baseUnitQty), baseUnit: gram }, gram);
  assert.equal(toBaseQuantity(product, gram, moved.quantity).toString(), '1000', 'still a kilogram of goods');
});
