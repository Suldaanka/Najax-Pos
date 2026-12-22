/**
 * What may be deleted, and what must stay.
 *
 * One rule for the server, the offline store and every screen: a record that
 * other records depend on is never deleted silently. Either the delete is
 * refused with a reason the shopkeeper can read, or the records that depend
 * on it are released with it.
 *
 * The guards look at the same records the screens show, so the message a
 * screen shows before the delete is the message the store gives when the
 * delete is attempted.
 */

const asRows = (records, table) => (records && Array.isArray(records[table]) ? records[table] : []);
const idOf = (row) => (row && row.id !== undefined && row.id !== null ? String(row.id) : '');
const itemsOf = (row) => (row && Array.isArray(row.items) ? row.items : []);
const money = (row) => Number(row && (row.balance ?? row.amount ?? 0)) || 0;

/**
 * The tables whose rows other records point at.
 *
 * Each guard answers one question: may this row go, and if not, why not.
 */
const GUARDS = {
  // A product that has been sold or bought cannot go: the sale and purchase
  // records name it, and their stock movements are part of the books.
  products: (id, records) => {
    const history = ['sales', 'purchases', 'refunds'].flatMap((table) => asRows(records, table)
      .filter((row) => itemsOf(row).some((item) => String(item.productId) === id)));
    if (history.length) return 'This product has sales or purchase history, so it cannot be deleted.';
    return null;
  },
  // A unit a product measures itself in cannot go: the product would be left
  // with a conversion it cannot make sense of.
  units: (id, records) => {
    const unit = asRows(records, 'units').find((row) => idOf(row) === id);
    const code = unit ? String(unit.code ?? '').toLowerCase() : '';
    const used = asRows(records, 'products').filter((product) => (product.units || [])
      .some((row) => String(row.id) === id || (code && String(row.abbreviation ?? row.unitCode ?? '').toLowerCase() === code)));
    if (used.length) return 'This unit is used by a product, so it cannot be deleted.';
    return null;
  },
  // A category that still groups products cannot go.
  categories: (id, records) => {
    const used = asRows(records, 'products').filter((product) => String(product.categoryId ?? '') === id);
    if (used.length) return 'This category still has products in it, so it cannot be deleted.';
    return null;
  },
  // A customer who still owes money cannot go: the credit would be lost.
  customers: (id, records) => {
    const owing = asRows(records, 'loans')
      .filter((loan) => String(loan.customerId ?? '') === id && money(loan) > 0);
    if (owing.length) return 'This customer still has an open balance, so they cannot be deleted.';
    return null;
  },
  // A supplier who has been paid for deliveries cannot go: the purchase
  // history names them.
  suppliers: (id, records) => {
    const used = asRows(records, 'purchases').filter((purchase) => String(purchase.supplierId ?? '') === id);
    if (used.length) return 'This supplier has purchase history, so they cannot be deleted.';
    return null;
  },
  // An expense category that still groups expenses cannot go.
  'expense-categories': (id, records) => {
    const name = String((asRows(records, 'expense-categories').find((row) => idOf(row) === id) || {}).name ?? '').toLowerCase();
    const used = asRows(records, 'expenses').filter((expense) => String(expense.category ?? '').toLowerCase() === name);
    if (used.length) return 'This category still has expenses in it, so it cannot be deleted.';
    return null;
  },
  // A credit that has money paid against it is part of the books.
  loans: (id, records) => {
    const loan = asRows(records, 'loans').find((row) => idOf(row) === id);
    const payments = loan ? (Array.isArray(loan.payments) ? loan.payments : []).length
      + (Array.isArray(loan.items) ? loan.items.filter((item) => String(item.type ?? '').toUpperCase() === 'PAYMENT').length : 0) : 0;
    if (payments) return 'This credit has payments recorded against it, so it cannot be deleted.';
    return null;
  },
  // A sale that has been refunded is part of the books.
  sales: (id, records) => {
    const refunded = asRows(records, 'refunds').filter((refund) => String(refund.saleId ?? '') === id);
    if (refunded.length) return 'This sale has refunds against it, so it cannot be deleted.';
    return null;
  },
};

/**
 * Whether a record may be deleted.
 *
 * Returns the reason when it may not, so the screen can say what is holding
 * it — before the shopkeeper is asked to confirm anything.
 */
function canDelete(table, id, records = {}) {
  const key = String(table || '');
  const guard = GUARDS[key];
  if (!guard) return { allowed: true, reason: null };
  const reason = guard(String(id ?? ''), records || {});
  return reason ? { allowed: false, reason } : { allowed: true, reason: null };
}

/**
 * The tables a record may be deleted from, and what each one is called in
 * the confirmation a shopkeeper reads.
 */
const DELETABLE = {
  products: 'product',
  categories: 'category',
  units: 'unit',
  customers: 'customer',
  suppliers: 'supplier',
  sales: 'sale',
  purchases: 'purchase',
  refunds: 'refund',
  expenses: 'expense',
  'expense-categories': 'expense category',
  'recurring-expenses': 'recurring expense',
  loans: 'credit',
  'held-carts': 'held cart',
  branches: 'branch',
  notifications: 'notification',
  'stock-transfers': 'stock transfer',
  'exchange-rates': 'exchange rate',
  accounts: 'financial account',
  transactions: 'transaction',
  staff: 'staff member',
  invitations: 'invitation',
};

/** What a record of this kind is called, in the confirmation a shopkeeper reads. */
function recordLabel(table) {
  return DELETABLE[String(table || '')] || 'record';
}

module.exports = { canDelete, recordLabel, DELETABLE };
