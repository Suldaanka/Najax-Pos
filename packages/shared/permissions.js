/**
 * What each role may do, in one place.
 *
 * The server checks these rules on every request and the offline store checks
 * the same rules before it records a change on the device. That matters for
 * offline use: a write the server would refuse must be refused on the device
 * too, otherwise the queue fills up with operations that can only fail when
 * they are replayed hours later.
 *
 * Roles come from the `Role` enum in the Prisma schema. A capability lists the
 * roles that hold it; `can()` answers the question for one role.
 */

const ALL_ROLES = ['OWNER', 'MANAGER', 'BRANCH_MANAGER', 'STORE_MANAGER', 'STOREKEEPER', 'SELLER', 'INVENTORY_MANAGER', 'ACCOUNTANT', 'STAFF', 'PLATFORM_ADMIN'];
// Roles that run the whole business.
const MANAGERS = ['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'INVENTORY_MANAGER', 'BRANCH_MANAGER', 'STORE_MANAGER'];
// Roles that see every branch of the business, not just their own.
const ALL_BRANCHES = ['OWNER', 'PLATFORM_ADMIN', 'MANAGER'];

const PERMISSIONS = {
  // Catalogue. A cashier does not create products, units or categories.
  'products.write': MANAGERS,
  'units.write': MANAGERS,
  'categories.write': [...MANAGERS, 'ACCOUNTANT'],
  // Counter work. Every member of the business may do this at the till.
  'customers.write': ALL_ROLES,
  'heldCarts.write': ALL_ROLES,
  'sales.write': ALL_ROLES,
  'sales.delete': ['OWNER'],
  // Stock coming in. A staff member may record a purchase for their branch.
  'purchases.write': [...MANAGERS, 'STAFF'],
  'purchases.delete': MANAGERS,
  'suppliers.write': MANAGERS,
  'stockTransfers.create': ['OWNER', 'STAFF'],
  'stockTransfers.approve': ['OWNER'],
  // Money. Only the roles that own the numbers move them.
  'expenses.write': [...ALL_BRANCHES, 'BRANCH_MANAGER', 'ACCOUNTANT'],
  'expenses.update': ['OWNER'],
  'expenses.delete': ['OWNER'],
  'expenses.pay': ['OWNER', 'MANAGER', 'ACCOUNTANT'],
  'expenseCategories.write': ['OWNER', 'MANAGER', 'ACCOUNTANT'],
  'expenseCategories.delete': ['OWNER'],
  'recurringExpenses.write': ['OWNER'],
  'financials.read': ['OWNER', 'MANAGER', 'BRANCH_MANAGER', 'ACCOUNTANT'],
  'financials.write': ['OWNER', 'MANAGER', 'ACCOUNTANT'],
  // Credit.
  'loans.write': [...ALL_BRANCHES, 'BRANCH_MANAGER', 'ACCOUNTANT'],
  'refunds.write': [...ALL_BRANCHES, 'BRANCH_MANAGER', 'ACCOUNTANT'],
  // Settings and rates.
  'exchangeRates.write': ['OWNER', 'PLATFORM_ADMIN', 'MANAGER'],
  'branches.write': ['OWNER'],
  'staff.manage': ['OWNER'],
  'business.edit': ['OWNER'],
  'subscription.manage': ['OWNER'],
  'audit.read': ['OWNER'],
  // Central Store (Main Warehouse) management.
  'centralStore.read': ['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'STORE_MANAGER', 'STOREKEEPER', 'BRANCH_MANAGER', 'INVENTORY_MANAGER'],
  'centralStore.manage': ['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'STORE_MANAGER'],
  'centralStore.receive': ['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'STORE_MANAGER', 'STOREKEEPER'],
  'centralStore.approve': ['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'STORE_MANAGER'],
  'centralStore.dispatch': ['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'STORE_MANAGER', 'STOREKEEPER'],
  'centralStore.adjust': ['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'STORE_MANAGER'],
  'centralStore.request': ['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'BRANCH_MANAGER', 'INVENTORY_MANAGER'],
  'centralStore.receiveBranch': ['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'BRANCH_MANAGER', 'INVENTORY_MANAGER'],
  'centralStore.users': ['OWNER', 'PLATFORM_ADMIN', 'MANAGER'],
  'centralStore.reports': ['OWNER', 'PLATFORM_ADMIN', 'MANAGER', 'STORE_MANAGER', 'ACCOUNTANT'],
};

/** Roles that see every branch of the business rather than only their own. */
function seesAllBranches(role) {
  return ALL_BRANCHES.includes(String(role || '').toUpperCase());
}

/** Whether a role holds a capability. An unknown role holds nothing. */
function can(role, capability) {
  const roles = PERMISSIONS[capability];
  if (!roles) return false;
  return roles.includes(String(role || '').toUpperCase());
}

/**
 * The capability a write on a local table needs.
 *
 * The tables are the ones the offline store keeps on the device. `method` and
 * `action` pick the finer capabilities where a table has them (a sale can be
 * written but only an owner can delete one).
 */
function capabilityFor(table, method = 'POST', action = '') {
  const verb = String(method || 'POST').toUpperCase();
  const table_ = String(table || '');
  const byTable = {
    products: 'products.write',
    units: 'units.write',
    categories: 'categories.write',
    customers: 'customers.write',
    suppliers: 'suppliers.write',
    'expense-categories': 'expenseCategories.write',
    'recurring-expenses': 'recurringExpenses.write',
    'held-carts': 'heldCarts.write',
    sales: 'sales.write',
    purchases: 'purchases.write',
    refunds: 'refunds.write',
    loans: 'loans.write',
    branches: 'branches.write',
    'stock-transfers': 'stockTransfers.create',
    'exchange-rates': 'exchangeRates.write',
    'stock-logs': 'products.write',
    expenses: 'expenses.write',
  };
  if (table_ === 'expenses') {
    if (verb === 'DELETE') return 'expenses.delete';
    if (verb === 'PUT' || verb === 'PATCH') return 'expenses.update';
    return 'expenses.write';
  }
  if (table_ === 'expense-categories' && verb === 'DELETE') return 'expenseCategories.delete';
  if (table_ === 'sales' && verb === 'DELETE') return 'sales.delete';
  if (table_ === 'purchases' && verb === 'DELETE') return 'purchases.delete';
  if (table_ === 'stock-transfers' && ['approve', 'complete', 'cancel'].includes(String(action || ''))) return 'stockTransfers.approve';
  return byTable[table_] || null;
}

/** What each capability is called, in words a shop owner would use. */
const CAPABILITY_LABELS = {
  'products.write': 'products',
  'units.write': 'units',
  'categories.write': 'categories',
  'customers.write': 'customers',
  'heldCarts.write': 'held carts',
  'sales.write': 'sales',
  'sales.delete': 'sales',
  'purchases.write': 'purchases',
  'purchases.delete': 'purchases',
  'suppliers.write': 'suppliers',
  'exchangeRates.write': 'exchange rates',
  'expenses.write': 'expenses',
  'expenses.update': 'expenses',
  'expenses.delete': 'expenses',
  'expenses.pay': 'expense payments',
  'expenseCategories.write': 'expense categories',
  'expenseCategories.delete': 'expense categories',
  'recurringExpenses.write': 'recurring expenses',
  'financials.read': 'the money screens',
  'financials.write': 'the money screens',
  'loans.write': 'loans',
  'refunds.write': 'refunds',
  'branches.write': 'branches',
  'stockTransfers.create': 'stock transfers',
  'stockTransfers.approve': 'stock transfers',
  'staff.manage': 'staff and permissions',
  'business.edit': 'the business details',
  'subscription.manage': 'the plan',
  'audit.read': 'the audit log',
};

/** The message shown when a role tries something it may not do. */
function deniedMessage(role, capability) {
  const label = String(role || 'member').replaceAll('_', ' ').toLowerCase();
  const what = CAPABILITY_LABELS[capability] || String(capability || 'this record').replaceAll('.', ' ');
  return `A ${label} account cannot change ${what}. Ask the owner to make this change.`;
}

module.exports = { PERMISSIONS, ALL_ROLES, ALL_BRANCHES, MANAGERS, CAPABILITY_LABELS, can, capabilityFor, seesAllBranches, deniedMessage };
