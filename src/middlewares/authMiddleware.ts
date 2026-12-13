import { Request, Response, NextFunction } from "express";
import { prisma } from "../lib/prisma";
import { can, deniedMessage } from "@najax/shared/permissions";

export interface AuthRequest extends Request {
    user?: any;
    session?: any;
}

/**
 * Direct token validation middleware.
 * 
 * Instead of relying on better-auth's auth.api.getSession() which requires
 * the expo() plugin to correctly parse mobile headers (which has been
 * unreliable), we directly query the Prisma Session table using the raw
 * token from the request. This works regardless of how the token is sent.
 *
 * Token sources (checked in order):
 * 1. `x-session-token` header   (better-auth/expo standard)
 * 2. `Authorization: Bearer`    (standard REST pattern)
 */
export const checkAuth = async (req: AuthRequest, res: Response, next: NextFunction) => {
    try {
        // Extract token from multiple possible headers
        let token: string | null = null;

        const xSessionToken = req.headers['x-session-token'];
        if (xSessionToken && typeof xSessionToken === 'string') {
            token = xSessionToken;
        } else {
            const authHeader = req.headers['authorization'];
            if (authHeader && authHeader.startsWith('Bearer ')) {
                token = authHeader.replace('Bearer ', '').trim();
            }
        }

        // Check Cookie header if no token found in headers
        if (!token && req.headers.cookie) {
            const cookies: Record<string, string> = {};
            req.headers.cookie.split(';').forEach(c => {
                const parts = c.trim().split('=');
                if (parts.length >= 2) {
                    const key = parts[0];
                    const val = parts.slice(1).join('=');
                    cookies[key] = decodeURIComponent(val);
                }
            });

            const rawCookieToken = cookies['najax.session_token'] ||
                                   cookies['better-auth.session_token'] ||
                                   cookies['__Secure-najax.session_token'] ||
                                   cookies['__Secure-better-auth.session_token'];

            if (rawCookieToken) {
                // Better-auth tokens in cookies might be stored as "token" or "token.signature"
                token = rawCookieToken.split('.')[0];
            }
        }

        if (!token) {
            console.warn(`[AUTH] No token in request to ${req.path}`);
            return res.status(401).json({ error: "Unauthorized" });
        }

        // Direct DB lookup — no dependency on better-auth session parsing
        const sessionRecord = await prisma.session.findUnique({
            where: { token },
            include: { user: true }
        });

        if (!sessionRecord) {
            console.warn(`[AUTH] No session found for token (first 8): ${token.substring(0, 8)}...`);
            return res.status(401).json({ error: "Unauthorized" });
        }

        // Check session expiry
        if (sessionRecord.expiresAt < new Date()) {
            console.warn(`[AUTH] Session expired for user ${sessionRecord.userId}`);
            return res.status(401).json({ error: "Session expired" });
        }

        const dbUser = sessionRecord.user;
        if (!dbUser) {
            return res.status(401).json({ error: "User not found" });
        }

        req.user = dbUser;
        req.session = sessionRecord;

        if (process.env.NODE_ENV !== 'production') { // Force logging for now
            console.log(`[AUTH] User: ${dbUser.email}, ID: ${dbUser.id}, ActiveBusiness: ${dbUser.activeBusinessId}`);
        }

        // Fetch user role and business name for the active business
        // OR Self-heal if no activeBusinessId is currently selected
        if (!req.user.activeBusinessId) {
            const firstMembership = await prisma.businessMember.findFirst({
                where: { userId: req.user.id },
                include: {
                    business: {
                        select: { name: true }
                    }
                }
            });

            if (firstMembership) {
                // Update the user record so future requests are faster
                await prisma.user.update({
                    where: { id: req.user.id },
                    data: { activeBusinessId: firstMembership.businessId }
                });
                
                req.user.activeBusinessId = firstMembership.businessId;
                req.user.role = firstMembership.role;
                req.user.memberBranchId = firstMembership.branchId;
                req.user.activeBusinessName = firstMembership.business.name;
                
                if (process.env.NODE_ENV !== 'production') {
                    console.log(`[AUTH] Self-healed: Set activeBusinessId to ${firstMembership.businessId} for user ${req.user.id}`);
                }
            }
        } else {
            // Already has an activeBusinessId, just fetch the role/name
            const membership = await prisma.businessMember.findUnique({
                where: {
                    userId_businessId: {
                        userId: req.user.id,
                        businessId: req.user.activeBusinessId
                    }
                },
                include: {
                    business: {
                        select: { name: true }
                    }
                }
            });

            if (membership && membership.status === 'ACTIVE') {
                req.user.role = membership.role;
                req.user.memberBranchId = membership.branchId;
                req.user.activeBusinessName = membership.business.name;
            } else {
                return res.status(403).json({error:'You no longer have access to this business'});
            }
        }

        next();
    } catch (error: any) {
        console.error("Auth Middleware Error:", error?.message || error);
        res.status(500).json({ error: "Internal Server Error", detail: error?.message });
    }
};

export const checkRole = (roles: string[]) => {
    return (req: AuthRequest, res: Response, next: NextFunction) => {
        if (!req.user || !roles.includes(req.user.role)) {
            return res.status(403).json({ error: "Forbidden: Insufficient Permissions" });
        }
        next();
    };
};

/**
 * The same rules the mobile app checks before it records a change offline.
 *
 * The capability table lives in the shared package, so a write the server
 * would refuse is refused on the device too — the phone never queues an
 * operation that can only fail later.
 */
export const checkPermission = (capability: string) => {
    return (req: AuthRequest, res: Response, next: NextFunction) => {
        if (!req.user || !can(req.user.role, capability)) {
            return res.status(403).json({ error: deniedMessage(req.user?.role, capability) });
        }
        next();
    };
};
