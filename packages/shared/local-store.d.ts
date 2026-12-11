export function newState(scope: any): any;
export function localRequest(state: any, url: string, method: string, input: any, makeId: () => string): any;
export function isLocalRoute(url: string): boolean;
export function isCloud(usage: any, now?: number): boolean;
export const tables: string[];
