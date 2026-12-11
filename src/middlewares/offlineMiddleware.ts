import { createHash } from 'node:crypto';
import { rootPrisma } from '../lib/prisma';
import { transactionContext } from '../lib/transactionContext';
import { SubscriptionService } from '../services/subscriptionService';
import { checkAuth } from './authMiddleware';
import { isLocalRoute } from '@najax/shared/local-store';

export function offlineWrites(req: any, res: any, next: any) {
    if (!isLocalRoute(req.originalUrl) && !req.headers['x-najax-business']) return next();
    return checkAuth(req, res, async () => {
        const businessId = req.user.activeBusinessId, userId = req.user.id;
        try {
            if (req.headers['x-najax-business'] && req.headers['x-najax-business'] !== businessId) return res.status(409).json({error:'Active business changed. Switch back before syncing.'});
            if(req.method==='GET'||!isLocalRoute(req.originalUrl))return next();
            const usage = await SubscriptionService.getUsage(businessId);
            if (!usage.cloudStorage) return res.status(403).json({error:'Free business data must be saved locally on this device.',code:'LOCAL_STORAGE_REQUIRED'});
            const operationId = req.headers['x-najax-operation'];
            if (!operationId) return next();
            if (typeof operationId !== 'string' || !/^[a-zA-Z0-9_-]{10,100}$/.test(operationId)) return res.status(400).json({error:'Invalid operation identifier'});
            const fingerprint = createHash('sha256').update(JSON.stringify([req.method,req.originalUrl,req.body])).digest('hex');
            const send = res.json.bind(res), originalSend=res.send.bind(res), originalEnd=res.end.bind(res);
            let response: any, status = 200;
            try {
                await rootPrisma.$transaction(async tx => {
                    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${businessId+':'+userId+':'+operationId},0))`;
                    const receipts: any[] = await tx.$queryRaw`SELECT * FROM "OfflineReceipt" WHERE "businessId"=${businessId} AND "userId"=${userId} AND "operationId"=${operationId}`;
                    if (receipts[0]) {
                        if (receipts[0].fingerprint !== fingerprint) throw new Error('Operation identifier reused for different data');
                        response=receipts[0].response;status=receipts[0].status;return;
                    }
                    await new Promise<void>((resolve,reject) => {
                        const timeout=setTimeout(()=>reject(new Error('Offline replay timed out')),55000);
                        res.json=(body:any)=>{clearTimeout(timeout);response=body;status=res.statusCode;status>=400?reject(Object.assign(new Error('Request rejected'),{captured:true})):resolve();return res;};
                        res.send=(body:any)=>res.json(body??null);
                        res.end=(body:any)=>res.json(body??null);
                        transactionContext.run(tx,()=>{try{next();}catch(e){clearTimeout(timeout);reject(e);}});
                    });
                    await tx.$executeRaw`INSERT INTO "OfflineReceipt" ("businessId","userId","operationId","fingerprint","status","response") VALUES (${businessId},${userId},${operationId},${fingerprint},${status},${JSON.stringify(response)}::jsonb)`;
                },{timeout:60000,maxWait:10000});
            } catch(e:any) {
                if(!e.captured){status=409;response={error:e.message};}
            } finally {res.json=send;res.send=originalSend;res.end=originalEnd;}
            return status===204?res.status(status).end():res.status(status).json(response);
        } catch(e:any) {return res.status(503).json({error:'Could not verify cloud storage entitlement',details:e.message});}
    });
}
