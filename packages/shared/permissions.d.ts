export const PERMISSIONS: Record<string, string[]>;
export const ALL_ROLES: string[];
export const ALL_BRANCHES: string[];
export const MANAGERS: string[];
export const CAPABILITY_LABELS: Record<string, string>;

/** Whether a role holds a capability. */
export function can(role: string | null | undefined, capability: string): boolean;

/** The capability a write on a local table needs. */
export function capabilityFor(table: string, method?: string, action?: string): string | null;

/** Whether the role sees every branch of the business rather than only their own. */
export function seesAllBranches(role: string | null | undefined): boolean;

/** The message shown when a role tries something it may not do. */
export function deniedMessage(role: string | null | undefined, capability: string | null): string;
