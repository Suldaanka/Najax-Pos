export function dashboardRange(from?: string, to?: string, now?: Date): { start: Date; end: Date };
export function buildDashboard(records: any, range: { start: Date; end: Date }): any;

/** Whether a sale counts as money in. */
export function isPaidSale(row: any): boolean;

export type BusinessTotals = {
  /** What the sales came to. */
  revenue: number;
  /** What the goods sold cost the shop. */
  costOfGoods: number;
  /** What running the business cost. */
  expenses: number;
  /** Revenue less the cost of the goods sold. */
  grossProfit: number;
  /** What is left after the goods sold and the running costs. */
  netProfit: number;
  /** What the stock on the shelf is worth, at what the shop paid. */
  stockValue: number;
  /** Gross profit as a share of revenue. */
  margin: number;
};

/** The money the shop is sitting on, and what it has earned. */
export function businessTotals(records: {
  sales?: any[];
  expenses?: any[];
  refunds?: any[];
  products?: any[];
}): BusinessTotals;
