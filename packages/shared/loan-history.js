const Decimal = require('decimal.js');
const dec = value => new Decimal(value ?? 0);

// Older device-only loans stored product lines in `items` and included the
// checkout payment in both totalAmount and paidAmount. Present those records
// as the same credit/payment ledger returned by the cloud API, without writing
// to the saved record during reads.
function normalizeLoan(loan, sale) {
  const {payments = [], ...result} = loan;
  const legacy = (loan.items || []).some(item => item.productId && !item.type);
  const recordedPayments = payments.reduce((sum, item) => sum.plus(item.amount || 0), dec(0));
  const upfront = legacy ? dec(sale?.paidAmount ?? Decimal.max(0, dec(loan.paidAmount).minus(recordedPayments))) : dec(0);
  const total = Decimal.max(0, dec(loan.totalAmount).minus(upfront));
  const paid = Decimal.max(0, dec(loan.paidAmount).minus(upfront));
  let items = legacy ? [] : (loan.items || []).filter(item => item.type && item.amount != null).map(item => ({...item}));
  if (!items.some(item => item.type !== 'PAYMENT') && total.gt(0)) {
    items.unshift({id: loan.id + ':credit', type: 'ADJUSTMENT', amount: total.toString(), createdAt: loan.createdAt, saleId: loan.saleId, note: loan.saleId ? 'Credit from sale: ' + loan.saleId : 'Initial credit'});
  }
  for (const payment of payments) if (!items.some(item => item.id === payment.id)) items.push({...payment, type: 'PAYMENT'});
  const ledgerPaid = items.filter(item => item.type === 'PAYMENT').reduce((sum, item) => sum.plus(item.amount), dec(0));
  if (paid.gt(ledgerPaid)) items.push({id: loan.id + ':opening-payment', type: 'PAYMENT', amount: paid.minus(ledgerPaid).toString(), createdAt: loan.createdAt, note: 'Previously recorded payment'});
  return {...result, totalAmount: total.toString(), paidAmount: paid.toString(), status: paid.gte(total) ? 'PAID' : paid.gt(0) ? 'PARTIAL' : 'PENDING', items};
}

module.exports = {normalizeLoan};
