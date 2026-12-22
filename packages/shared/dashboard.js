const Decimal = require('decimal.js');
const { productStockValue } = require('./valuation');
const n = v => new Decimal(v == null ? 0 : String(v));
const sum = (rows, field) => rows.reduce((v, row) => v.plus(n(row[field])), n(0));
// All callers use the same EAT calendar boundaries.
function dashboardRange(from, to, now = new Date()) {
  const today = new Date(now.getTime() + 3 * 3600000).toISOString().slice(0, 10);
  from ||= today.slice(0, 8) + '01'; to ||= today;
  if (![from,to].every(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)))) throw new Error('Invalid date range');
  const start = new Date(from + 'T00:00:00+03:00'), end = new Date(to + 'T23:59:59.999+03:00');
  if (start > end) throw new Error('Start date must be before end date');
  return { start, end };
}
/**
 * Whether a sale counts as money in.
 *
 * Mirrors how the app reads a sale, so the revenue on screen and the profit
 * below it are never two different numbers.
 */
function isPaidSale(row) {
  const state = String(row.paymentStatus ?? row.status ?? 'PAID').toUpperCase();
  return !/REFUND|PEND|PART|LOAN|CREDIT|UNPAID/.test(state);
}

/**
 * The money the shop is sitting on, and what it has earned.
 *
 * Stock value is what the stock on the shelf cost the shop. Net profit is
 * what is left of the sales once the goods sold and the running costs are
 * taken off — the figure that says whether the business is actually making
 * money.
 */
function businessTotals({sales = [], expenses = [], refunds = [], products = []}) {
  const revenue = sum(sales, 'totalAmount').minus(sum(refunds, 'totalAmount'));
  // What the goods that were sold cost. The cost is snapshotted on the sale
  // line, so a later price change cannot rewrite last month's profit.
  const costOfGoods = sales.reduce((v, sale) => v.plus((sale.items || []).reduce((x, item) => {
    const baseQty = n(item.baseQty ?? n(item.quantity).times(item.unitMultiplier || 1));
    return x.plus(n(item.costSnapshot).times(baseQty));
  }, n(0))), n(0));
  const spent = sum(expenses, 'amount');
  // What the stock on the shelf is worth, at what the shop paid for it.
  // The cost of a base unit times the stock in base units — the same rule
  // every other stock screen uses, so the dashboard never disagrees with the
  // stock list.
  const stockValue = products.reduce((v, product) => v.plus(productStockValue(product)), n(0));
  const grossProfit = revenue.minus(costOfGoods);
  return {
    revenue: revenue.toNumber(),
    costOfGoods: costOfGoods.toNumber(),
    expenses: spent.toNumber(),
    grossProfit: grossProfit.toNumber(),
    netProfit: grossProfit.minus(spent).toNumber(),
    stockValue: stockValue.toDecimalPlaces(2).toNumber(),
    margin: revenue.isZero() ? 0 : grossProfit.div(revenue).times(100).toNumber(),
  };
}
function buildDashboard({sales = [], expenses = [], refunds = [], products = [], loans = [], customers = [], purchases = []}, range) {
  const within = (r, field='createdAt') => { const t = new Date(r[field]); return t >= range.start && t <= range.end; };
  sales = sales.filter(s => within(s)); expenses = expenses.filter(e => within(e,'date')); refunds = refunds.filter(r=>within(r));
  purchases = purchases.filter(p => within(p, 'date'));
  const payments = {}, days = {}, top = {}, purchaseDays = {};
  let sold = n(0);
  for (const sale of sales) {
    const method = sale.paymentMethod || 'OTHER';
    payments[method] = n(payments[method]).plus(n(sale.totalAmount)).toString();
    const day = new Date(new Date(sale.createdAt).getTime() + 3*3600000).toISOString().slice(0,10);
    days[day] = n(days[day]).plus(n(sale.totalAmount)).toString();
    for (const item of sale.items || []) {
      const baseQty = n(item.baseQty ?? n(item.quantity).times(item.unitMultiplier || 1));
      sold = sold.plus(baseQty);
      const row = top[item.productId] ||= { product: products.find(p=>p.id===item.productId) || item.product || {id:item.productId,name:'Deleted product'}, totalSold:n(0), revenue:n(0),unitName:item.baseUnitName || '' };
      row.totalSold = row.totalSold.plus(baseQty);
      // Stored item.price already includes the line discount.
      row.revenue = row.revenue.plus(n(item.quantity).times(n(item.price)).times(n(1).minus(n(sale.discountPercentage).div(100))));
    }
  }
  // What the shop paid for stock. Kept apart from expenses — this money
  // became inventory rather than being spent on running the business.
  for (const purchase of purchases) {
    const day = new Date(new Date(purchase.date || purchase.createdAt).getTime() + 3*3600000).toISOString().slice(0,10);
    purchaseDays[day] = n(purchaseDays[day]).plus(n(purchase.totalAmount)).toString();
  }
  const gross = sum(sales,'totalAmount'), returned = sum(refunds,'totalAmount'), spent = sum(expenses,'amount');
  const bought = sum(purchases,'totalAmount');
  const out = products.filter(p=>n(p.stockQuantity).lte(0));
  const totals = businessTotals({sales, expenses, refunds, products});
  return {
    revenue: gross.minus(returned).toNumber(), monthlyRevenue:gross.minus(returned).toNumber(), grossRevenue:gross.toNumber(), refunded:returned.toNumber(),
    // What the shop is sitting on, and what it earned.
    stockValue: totals.stockValue, costOfGoods: totals.costOfGoods, grossProfit: totals.grossProfit, netProfit: totals.netProfit, profitMargin: totals.margin,
    expenses:spent.toNumber(),monthlyExpenses:spent.toNumber(), recurringExpenses:0,
    netRevenue:gross.minus(returned).minus(spent).toNumber(),
    // The cost of the stock that was bought in this period.
    purchaseCost:bought.toNumber(), purchaseCount:purchases.length,
    pendingLoans:loans.filter(l=>['PENDING','PARTIAL'].includes(l.status)).reduce((v,l)=>v.plus(n(l.totalAmount).minus(n(l.paidAmount))),n(0)).toNumber(),
    outOfStock:out.slice(0,5),outOfStockCount:out.length,totalSalesCount:sales.length,totalProductsSold:sold.toNumber(),totalCustomersCount:customers.length,
    recentTransactions:[...sales].sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt)).slice(0,8),
    topProducts:Object.values(top).sort((a,b)=>b.totalSold.cmp(a.totalSold)).slice(0,5).map(t=>({...t,totalSold:t.totalSold.toNumber(),sold:t.totalSold.toNumber(),quantity:t.totalSold.toNumber(),revenue:t.revenue.toNumber(),unitPrice:t.product.sellingPrice??null})),
    paymentMethods:Object.entries(payments).map(([name,amount])=>({name,amount:Number(amount)})),
    chartData:Object.entries(days).sort(([a],[b])=>a.localeCompare(b)).map(([day,amount])=>({day,name:day,uv:Number(amount)})),
    purchaseChartData:Object.entries(purchaseDays).sort(([a],[b])=>a.localeCompare(b)).map(([day,amount])=>({day,name:day,uv:Number(amount)})),
    range:{from:range.start.toISOString(),to:range.end.toISOString()},
  };
}
module.exports = {dashboardRange,buildDashboard,businessTotals,isPaidSale};
