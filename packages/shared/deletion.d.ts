export interface DeletionRecords {
  products?: any[];
  categories?: any[];
  units?: any[];
  customers?: any[];
  suppliers?: any[];
  sales?: any[];
  purchases?: any[];
  refunds?: any[];
  expenses?: any[];
  'expense-categories'?: any[];
  loans?: any[];
  [table: string]: any[] | undefined;
}

export interface DeletionVerdict {
  /** Whether the record may be deleted. */
  allowed: boolean;
  /** Why it may not, in words a shopkeeper can read. */
  reason: string | null;
}

/**
 * Whether a record may be deleted, and why not when it may not.
 *
 * The same rule the server and the offline store apply.
 */
export function canDelete(table: string, id: string, records?: DeletionRecords): DeletionVerdict;

/** What a record of this kind is called, in the confirmation a shopkeeper reads. */
export function recordLabel(table: string): string;

export const DELETABLE: Record<string, string>;
