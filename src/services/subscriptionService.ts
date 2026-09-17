import { prisma } from '../lib/prisma';

export interface PlanLimits {
  name: 'FREE' | 'BASIC' | 'MIDDLE' | 'PREMIUM' | 'BUSINESS' | 'PRO';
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

export const PLAN_LIMITS: Record<string, PlanLimits> = {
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
    priceMonthly: 5,
    priceYearly: 50, // ~2 months free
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
    displayName: 'Middle',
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
    displayName: 'Premium',
    priceMonthly: 20,
    priceYearly: 200,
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

export class SubscriptionService {
  /**
   * Get the normalized plan for a business.
   */
  static async getBusinessPlan(businessId: string): Promise<{
    plan: PlanLimits;
    status: string;
    expiryDate: Date | null;
    isTrial: boolean;
    daysRemaining: number;
  }> {
    const business = await prisma.business.findUnique({
      where: { id: businessId },
      include: {
        subscriptions: {
          where: { status: 'ACTIVE' },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
    });

    if (!business) {
      return {
        plan: PLAN_LIMITS.FREE,
        status: 'INACTIVE',
        expiryDate: null,
        isTrial: false,
        daysRemaining: 0,
      };
    }

    const activeSub = business.subscriptions[0];
    const expiry = business.subscriptionExpiry || activeSub?.endDate || null;
    let daysRemaining = 0;
    if (expiry) {
      const diffMs = new Date(expiry).getTime() - Date.now();
      daysRemaining = Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
    }

    // Determine plan key — supports the 4-tier enum (FREE / BASIC / MIDDLE / PREMIUM)
    // as well as legacy string values for safety during the rollout.
    const rawPlan = String(activeSub?.plan || 'FREE').toUpperCase();
    let planKey: keyof typeof PLAN_LIMITS = 'FREE';
    if (rawPlan === 'PREMIUM' || rawPlan.includes('PRO')) {
      planKey = 'PREMIUM';
    } else if (rawPlan === 'MIDDLE') {
      planKey = 'MIDDLE';
    } else if (rawPlan === 'BASIC' || rawPlan.includes('BUSINESS')) {
      planKey = 'BASIC';
    } else {
      planKey = 'FREE';
    }

    // If subscription is expired, treat as FREE or INACTIVE
    const isExpired = expiry && new Date(expiry).getTime() < Date.now();
    const status = isExpired ? 'EXPIRED' : business.subscriptionStatus || 'ACTIVE';

    const isTrial = activeSub?.amount ? Number(activeSub.amount) === 0 : true;

    return {
      plan: isExpired ? PLAN_LIMITS.FREE : PLAN_LIMITS[planKey] || PLAN_LIMITS.FREE,
      status,
      expiryDate: expiry,
      isTrial,
      daysRemaining,
    };
  }

  /**
   * Get current usage and limits for a business.
   */
  static async getUsage(businessId: string) {
    const { plan, status, expiryDate, isTrial, daysRemaining } = await this.getBusinessPlan(businessId);

    const [productCount, branchCount, staffCount] = await Promise.all([
      prisma.product.count({ where: { businessId } }),
      prisma.branch.count({ where: { businessId } }),
      prisma.businessMember.count({
        where: {
          businessId,
          role: 'STAFF',
        },
      }),
    ]);

    return {
      plan: plan.name,
      planName: plan.displayName,
      status,
      expiryDate,
      isTrial,
      daysRemaining,
      usage: {
        products: {
          current: productCount,
          max: plan.maxProducts,
          isApproaching: plan.maxProducts > 0 && productCount >= plan.maxProducts * 0.8,
          isExceeded: plan.maxProducts > 0 && productCount >= plan.maxProducts,
        },
        branches: {
          current: branchCount,
          max: plan.maxBranches,
          isApproaching: plan.maxBranches > 0 && branchCount >= plan.maxBranches * 0.8,
          isExceeded: plan.maxBranches > 0 && branchCount >= plan.maxBranches,
        },
        staff: {
          current: staffCount,
          max: plan.maxStaff,
          isApproaching: plan.maxStaff > 0 && staffCount >= plan.maxStaff * 0.8,
          isExceeded: plan.maxStaff > 0 && staffCount >= plan.maxStaff,
        },
      },
      features: plan.features,
      pricing: {
        free: PLAN_LIMITS.FREE,
        basic: PLAN_LIMITS.BASIC,
        middle: PLAN_LIMITS.MIDDLE,
        premium: PLAN_LIMITS.PREMIUM,
      },
    };
  }

  /**
   * Server-side check: Can this business create another product?
   */
  static async canCreateProduct(businessId: string): Promise<{ allowed: boolean; message?: string }> {
    const { plan } = await this.getBusinessPlan(businessId);
    if (plan.maxProducts === -1) return { allowed: true };

    const count = await prisma.product.count({ where: { businessId } });
    if (count >= plan.maxProducts) {
      return {
        allowed: false,
        message: `Your ${plan.displayName} plan limit of ${plan.maxProducts} products has been reached. Please upgrade to add more products.`,
      };
    }
    return { allowed: true };
  }

  /**
   * Server-side check: Can this business create another branch?
   */
  static async canCreateBranch(businessId: string): Promise<{ allowed: boolean; message?: string }> {
    const { plan } = await this.getBusinessPlan(businessId);
    if (plan.maxBranches === -1) return { allowed: true };

    const count = await prisma.branch.count({ where: { businessId } });
    if (count >= plan.maxBranches) {
      return {
        allowed: false,
        message: `Your ${plan.displayName} plan limit of ${plan.maxBranches} branch${plan.maxBranches > 1 ? 'es' : ''} has been reached. Please upgrade to add more branches.`,
      };
    }
    return { allowed: true };
  }

  /**
   * Server-side check: Can this business add another staff member?
   */
  static async canAddStaff(businessId: string): Promise<{ allowed: boolean; message?: string }> {
    const { plan } = await this.getBusinessPlan(businessId);
    if (plan.maxStaff === -1) return { allowed: true };

    const count = await prisma.businessMember.count({
      where: {
        businessId,
        role: 'STAFF',
      },
    });
    if (count >= plan.maxStaff) {
      return {
        allowed: false,
        message: `Your ${plan.displayName} plan limit of ${plan.maxStaff} staff account${plan.maxStaff > 1 ? 's' : ''} has been reached. Please upgrade to add more staff.`,
      };
    }
    return { allowed: true };
  }

  /**
   * Server-side check: Does this business have access to a specific feature?
   */
  static async hasFeature(businessId: string, featureKey: keyof PlanLimits['features']): Promise<boolean> {
    const { plan } = await this.getBusinessPlan(businessId);
    return Boolean(plan.features[featureKey]);
  }
}
