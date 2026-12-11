export function createOfflineClient(options: {
 storage: { read(key: string): Promise<any>; write(key: string, value: any, expectedRevision: number | null): Promise<void>; lock<T>(key: string, work: () => Promise<T>): Promise<T> };
 remote(url: string, method: string, body?: any, headers?: Record<string,string>): Promise<any>;
 identity(): Promise<any>; makeId(): string; notify?(status: any): void; isOnline?(): boolean;
}): {
  request(url: string, method?: string, body?: any, headers?: Record<string,string>): Promise<any>;
  sync(): Promise<any>;
  status(): Promise<any>;
  exportData(): Promise<string>;
  importData(json: string): Promise<{ ok: true; tables: number; outbox: number }>;
};
