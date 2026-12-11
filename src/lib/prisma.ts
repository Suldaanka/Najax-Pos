import { PrismaClient } from '@prisma/client';
import * as dotenv from 'dotenv';
import * as path from 'path';
import { transactionContext } from './transactionContext';

// Prisma Client is initialized using environment variables already loaded in server.ts

export const rootPrisma = new PrismaClient({
    log: ['error', 'warn']
});

// Offline replay and its receipt must commit together, including controllers
// that already open a transaction. Unrelated requests keep their own client.
export const prisma: PrismaClient = new Proxy(rootPrisma, {
    get(target, key) {
        const tx = transactionContext.getStore();
        if (tx && key === '$transaction') return (work: any) => typeof work === 'function' ? work(tx) : Promise.all(work);
        const client: any = tx || target;
        const value = client[key];
        return typeof value === 'function' ? value.bind(client) : value;
    },
});
