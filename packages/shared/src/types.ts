// Canonical types shared between web (Next.js) and mobile (React Native).
// Both clients MUST import these — no duplicates allowed in client apps.

export type ProductId = string;
export type BranchId = string;
export type BusinessId = string;

export interface ProductImage {
  id: string;
  productId: ProductId;
  url: string;
  position: number;
}

export interface ProductUnit {
  priceMode?: "AUTO" | "MANUAL";
  id: string;
  productId: ProductId;
  name: string;
  abbreviation?: string | null;
  /** Multiplier against the product base unit. e.g. 1 Carton = 24 Pieces => baseUnitQty=24 */
  baseUnitQty: number | string;
  costPrice?: number | string | null;
  quantityKind?: "COUNT" | "WEIGHT" | "VOLUME";
  conversionQuantity?: number | string | null;
  conversionUnitCode?: string | null;
  /** Measurement unit this row represents (pcs, g, kg, ml, L, sack, ...). */
  unitCode?: string | null;
  /** True for packages (sack, carton, jerrycan) that are sold in whole units. */
  isPackaging?: boolean;
  /** Explicit price for this unit. Missing prices block sales. */
  sellingPrice?: number | string | null;
  isBaseUnit: boolean;
  barcode?: string | null;
  /** Optional unit category (Weight/Volume/...) for client-side inference. */
  category?: string | null;
}

export interface Unit {
  measurementType?: "COUNT" | "WEIGHT" | "VOLUME";
  id: string;
  businessId?: BusinessId | null;
  name: string;
  code: string;
  category?: 'Quantity' | 'Packaging' | 'Weight' | 'Volume' | 'Length';
  unitCount?: number;
  isActive: boolean;
  isSystem?: boolean;
}

export interface InventoryLevel {
  branchId: BranchId;
  branchName?: string;
  stockQuantity: number | string;
}

export interface Product {
  unitConfigIssue?: string | null;
  id: ProductId;
  businessId: BusinessId;
  branchId?: BranchId | null;
  name: string;
  categoryId?: string | null;
  brandId?: string | null;
  barcode?: string | null;
  description?: string | null;
  piecesPerCarton?: number | null;
  piecesPerBag?: number | null;
  costPrice: number | string;
  sellingPrice: number | string;
  wholesalePrice?: number | string | null;
  minWholesaleQty?: number | null;
  lowStockThreshold?: number;
  /** How this product is measured: COUNT (pieces), WEIGHT (grams) or VOLUME (millilitres). */
  measurementKind?: "COUNT" | "WEIGHT" | "VOLUME";
  /** Smallest unit stock is kept in: pcs, g or ml. */
  baseUnit?: string | null;
  /** Catalogue unit matching the base unit, when the business has one. */
  unitId?: string | null;
  /** The unit stock is received in, e.g. "Sack". */
  purchaseUnitName?: string | null;
  /** How many base units one purchase unit holds, e.g. 50000 for a 50 kg sack. */
  purchaseUnitQuantity?: number | string | null;
  imageUrl?: string | null;
  image?: string | null;
  images: ProductImage[];
  units: ProductUnit[];
  inventoryLevels?: InventoryLevel[];
  category?: { id: string; name: string } | null;
  brand?: { id: string; name: string } | null;
  sourceBranchId?: string | null;
  sourceProductId?: string | null;
  stockQuantity?: number | string;
}

export interface CartItem {
  quantityKind?: string;
  /** The measurement kind of the product: COUNT, WEIGHT or VOLUME. */
  measurementKind?: "COUNT" | "WEIGHT" | "VOLUME";
  /** Set when the cashier sells a loose amount (1.5 kg) instead of a saved unit. */
  looseUnitCode?: string | null;
  discountPercentage?: number;
  id: ProductId;
  name: string;
  image?: string | null;
  imageUrl?: string | null;
  price: number;
  baseUnitPrice: number;
  quantity: number;
  unit?: string;
  productUnitId?: string | null;
  unitName?: string;
  baseUnitQty: number;
  availableUnits?: ProductUnit[];
  wholesalePrice?: number | string | null;
  minWholesaleQty?: number | null;
  sellingPrice?: number | string | null;
  /** Snapshot of original product so calc can be redone if units change */
  productSnapshot?: Pick<Product, 'units' | 'costPrice' | 'sellingPrice' | 'wholesalePrice' | 'minWholesaleQty' | 'image' | 'imageUrl' | 'images'>;
}

export interface PurchaseItem {
  productId?: ProductId;
  itemName?: string;
  quantity: number | string;
  baseQty?: number | string;
  costPrice: number | string;
  unitId?: string;
  unitName?: string;
  productUnitId?: string;
  unitMultiplier?: number | string;
  lotNumber?: string | null;
  expirationDate?: string | null;
}

export interface SaleItem {
  productId: ProductId;
  productUnitId?: string | null;
  unitName?: string | null;
  quantity: number | string;
  baseQty?: number | string;
  price: number | string;
}

export type StockLogType =
  | 'SALE'
  | 'PURCHASE'
  | 'RETURN'
  | 'ADJUSTMENT'
  | 'TRANSFER';

export interface InventoryLog {
  id: string;
  businessId: BusinessId;
  branchId?: BranchId | null;
  productId: ProductId;
  type: StockLogType;
  quantity: number | string;
  oldStock: number | string;
  newStock: number | string;
  note?: string | null;
  reference?: string | null;
  createdAt: string;
  product?: Product | null;
}

export interface StockMovementInput {
  businessId: BusinessId;
  branchId: BranchId | null;
  productId: ProductId;
  /** Signed, in base units. */
  quantity: number | string;
  type: StockLogType;
  note?: string;
  reference?: string;
  productUnitId?: string | null;
  unitName?: string | null;
  allowNegative?: boolean;
}

export interface TopProduct {
  product: Product;
  /** Total quantity sold in the window (sum across all units, base). */
  totalSold: number | string;
  /** Alias for totalSold — used by web dashboard. */
  sold: number | string;
  /** Alias for totalSold — used by web dashboard. */
  quantity: number | string;
  /** Total revenue in the window. */
  revenue: number | string;
  /** Display name of the unit the price was quoted in. */
  unitName?: string | null;
  currency?: string;
}

export interface DashboardStats {
  totalSales: number;
  totalRevenue: number;
  totalProductsSold: number;
  totalTransactions: number;
  totalCustomers: number;
  netProfit: number;
  outOfStock: number;
  lowStock: number;
  chartData: Array<{ day: string; revenue: number; label?: string }>;
  recentTransactions: Array<{
    id: string;
    createdAt: string;
    customer?: { id: string; name: string } | null;
    totalAmount: number | string;
    paymentMethod: string;
    type?: string;
  }>;
  topProducts: TopProduct[];
  paymentMethodsBreakdown?: Array<{ method: string; total: number; count: number }>;
}