const PLAN_LIMITS = {
  FREE: {
    name: 'FREE',
    displayName: 'Free',
    priceMonthly: 0,
    priceYearly: 0,
    maxProducts: 100,
    maxBranches: 1,
    maxStaff: 1,
    maxImportProducts: 20,
    salesHistoryDays: 30,
    features: {
      loans: false,
      cartonPieceInventory: true, // basic unit conversions always available
      profitAnalytics: false,
      expenseManagement: false,
      advancedReports: false,
      csvExport: false,
      barcodeGeneration: true,
      lowStockAlerts: false,
      productImages: false,
      emailNotifications: false,
      aiFeatures: false,
      prioritySupport: false,
    },
  },
  BASIC: {
    name: 'BASIC',
    displayName: 'Basic',
    priceMonthly: 6,
    priceYearly: 60,
    maxProducts: 1000,
    maxBranches: 2,            // intentionally unchanged from earlier — branches/staff
    maxStaff: 5,               // limits stay the same for Basic
    maxImportProducts: 500,
    salesHistoryDays: 365,
    features: {
      // Per spec: Basic allows ALL features EXCEPT barcode generation
      // and CSV export. Branches/staff limits unchanged.
      loans: true,
      cartonPieceInventory: true,
      profitAnalytics: true,
      expenseManagement: true,
      advancedReports: true,
      csvExport: false,           // ← gated
      barcodeGeneration: false,   // ← gated
      lowStockAlerts: true,
      productImages: true,
      emailNotifications: true,
      aiFeatures: false,
      prioritySupport: false,
    },
  },
  MIDDLE: {
    name: 'MIDDLE',
    displayName: 'Pro',
    priceMonthly: 15,
    priceYearly: 150,
    maxProducts: 5000,
    maxBranches: 5,
    maxStaff: 15,
    maxImportProducts: 2000,
    salesHistoryDays: -1, // unlimited
    features: {
      loans: true,
      cartonPieceInventory: true,
      profitAnalytics: true,
      expenseManagement: true,
      advancedReports: true,
      csvExport: true,
      barcodeGeneration: true,
      lowStockAlerts: true,
      productImages: true,
      emailNotifications: true,
      aiFeatures: false,
      prioritySupport: false,
    },
  },
  PREMIUM: {
    name: 'PREMIUM',
    displayName: 'Enterprise',
    priceMonthly: 35,
    priceYearly: 350,
    maxProducts: -1, // unlimited
    maxBranches: -1,
    maxStaff: -1,
    maxImportProducts: -1,
    salesHistoryDays: -1,
    features: {
      loans: true,
      cartonPieceInventory: true,
      profitAnalytics: true,
      expenseManagement: true,
      advancedReports: true,
      csvExport: true,
      barcodeGeneration: true,
      lowStockAlerts: true,
      productImages: true,
      emailNotifications: true,
      aiFeatures: true,
      prioritySupport: true,
    },
  },
};


module.exports = { PLAN_LIMITS };
