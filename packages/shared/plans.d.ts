export interface PlanLimits {
  // MIDDLE/PREMIUM are legacy persisted enum values. Their customer-facing
  // names are Pro and Enterprise until existing databases are migrated.
  name: 'FREE' | 'BASIC' | 'MIDDLE' | 'PREMIUM';
  displayName: string;
  priceMonthly: number;
  priceYearly: number;
  maxProducts: number;
  maxBranches: number;
  maxStaff: number;
  maxImportProducts: number;
  salesHistoryDays: number; // -1 for unlimited
  features: {
    loans: boolean;
    cartonPieceInventory: boolean;
    profitAnalytics: boolean;
    expenseManagement: boolean;
    advancedReports: boolean;
    csvExport: boolean;
    barcodeGeneration: boolean;
    lowStockAlerts: boolean;
    productImages: boolean;
    emailNotifications: boolean;
    aiFeatures: boolean;
    prioritySupport: boolean;
  };
}


export const PLAN_LIMITS: Record<string, PlanLimits>;
