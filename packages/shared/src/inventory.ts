// Single source of truth for inventory helpers (client-side).

import type { StockLogType } from './types';

export type StockMovementKind = StockLogType;

export function stockMovementKindLabel(kind: StockLogType): string {
  switch (kind) {
    case 'SALE':
      return 'Sold to customer';
    case 'PURCHASE':
      return 'Received from supplier';
    case 'RETURN':
      return 'Returned to stock';
    case 'ADJUSTMENT':
      return 'Manual adjustment';
    case 'TRANSFER':
      return 'Branch transfer';
    default:
      return String(kind);
  }
}

export function stockMovementKindBadge(kind: StockLogType): { variant: 'default' | 'success' | 'warning' | 'destructive'; arrow: '+' | '-' | '±' } {
  switch (kind) {
    case 'SALE':
      return { variant: 'default', arrow: '-' };
    case 'PURCHASE':
      return { variant: 'success', arrow: '+' };
    case 'RETURN':
      return { variant: 'warning', arrow: '+' };
    case 'ADJUSTMENT':
      return { variant: 'warning', arrow: '±' };
    case 'TRANSFER':
      return { variant: 'default', arrow: '±' };
    default:
      return { variant: 'default', arrow: '±' };
  }
}