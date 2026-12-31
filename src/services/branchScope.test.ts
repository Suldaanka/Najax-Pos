import assert from 'node:assert/strict';
import test from 'node:test';
import { branchWhereClause, type ReadBranchScope } from './branchScope';

test('Main Branch scope includes legacy null-branchId records (e.g. expenses, customers)', () => {
  const mainScope: ReadBranchScope = {
    businessId: 'biz_1',
    branchId: 'br_main',
    isAllBranches: false,
    isMainBranch: true,
    isAdmin: true,
  };
  assert.deepEqual(branchWhereClause(mainScope), {
    OR: [{ branchId: 'br_main' }, { branchId: null }],
  });
});

test('Secondary branch scope stays strictly isolated and excludes null-branchId records', () => {
  const secondaryScope: ReadBranchScope = {
    businessId: 'biz_1',
    branchId: 'br_secondary',
    isAllBranches: false,
    isMainBranch: false,
    isAdmin: true,
  };
  assert.deepEqual(branchWhereClause(secondaryScope), {
    branchId: 'br_secondary',
  });
});

test('All Branches (HQ) scope returns empty branch filter', () => {
  const hqScope: ReadBranchScope = {
    businessId: 'biz_1',
    branchId: null,
    isAllBranches: true,
    isMainBranch: false,
    isAdmin: true,
  };
  assert.deepEqual(branchWhereClause(hqScope), {});
});
