import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { prisma } from "./prisma";
import { InvitationService } from "../services/invitationService";
import { emailService } from "../services/emailService";
import { expo } from "@better-auth/expo";
import { Resend } from "resend";

const resendApiKey = process.env.RESEND_API_KEY;
const resend = resendApiKey ? new Resend(resendApiKey) : null;

async function sendWithResend(args: {
    to: string;
    subject: string;
    html: string;
    text?: string;
}) {
    if (!resend) {
        // Fall back to the existing SMTP/Mailtrap pipeline so dev still
        // works without a Resend key.
        return emailService.sendEmail(args);
    }
    const from = process.env.EMAIL_FROM || "onboarding@resend.dev";
    const r = await resend.emails.send({
        from,
        to: args.to,
        subject: args.subject,
        html: args.html,
        text: args.text,
    });
    if ((r as any).error) throw new Error((r as any).error.message ?? "Resend error");
    console.info(`[Email] Resend accepted ${args.subject} for ${args.to} (id: ${(r as any).data?.id ?? "unknown"})`);
    return r;
}

const getBaseURL = () => {
    // Force backend's own domain for OAuth redirect consistency
    const rawUrl = process.env.BETTER_AUTH_URL || (process.env.NODE_ENV === "production" ? "https://api.najax.app" : "http://localhost:5000");
    const baseUrl = rawUrl.endsWith("/api/auth") ? rawUrl : (rawUrl.endsWith("/") ? `${rawUrl}api/auth` : `${rawUrl}/api/auth`);
    console.log(`[AUTH] Initializing with baseURL: ${baseUrl} (NODE_ENV: ${process.env.NODE_ENV})`);
    return baseUrl;
};

const getGoogleCallbackURL = () => {
    const frontendUrl = process.env.FRONTEND_URL?.trim();
    const origin = frontendUrl && frontendUrl !== "*"
        ? frontendUrl.replace(/\/+$/, "")
        : process.env.NODE_ENV === "production"
            ? "https://najax.app"
            : getBaseURL().replace(/\/api\/auth$/, "");
    return `${origin}/api/auth/callback/google`;
};
export const auth = betterAuth({
    plugins: [
        expo()
    ],
    baseURL: getBaseURL(),
    trustHost: true, // Allow Railway proxy headers for accurate domain/protocol detection
    secret: process.env.BETTER_AUTH_SECRET,
    database: prismaAdapter(prisma, {
        provider: "postgresql",
    }),
    databaseHooks: {
        user: {
            create: {
                after: async (user) => {
                    await InvitationService.handlePendingInvitation(user.id, user.email);
                }
            }
        }
    },
    emailAndPassword: {
        enabled: true,
        // Disable email verification in development so devs can sign in
        // immediately after creating an account. Production sets
        // REQUIRE_EMAIL_VERIFICATION=true via the deployment env.
        requireEmailVerification: process.env.REQUIRE_EMAIL_VERIFICATION === 'true',
        async sendResetPassword(data, request) {
            await emailService.sendPasswordResetEmail(data.user.email, data.token);
        },
    },
    // Better Auth reads this at the top level. Keeping it under
    // emailAndPassword made verified accounts impossible to reach: sign-in
    // returned EMAIL_NOT_VERIFIED with no usable verification sender.
    emailVerification: {
        sendOnSignUp: false, // The web/mobile forms send the six-digit code.
        sendOnSignIn: false,
        async sendVerificationEmail(data: any) {
            const frontendUrl = process.env.FRONTEND_URL && process.env.FRONTEND_URL !== "*"
                ? process.env.FRONTEND_URL
                : "http://localhost:3000";
            const url = `${frontendUrl.replace(/\/$/, '')}/verify-email?token=${encodeURIComponent(data.token)}&email=${encodeURIComponent(data.user.email)}`;
            await sendWithResend({
                to: data.user.email,
                subject: "Verify your Najax POS email",
                html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:24px">
                          <h1 style="color:#10b981">Welcome to Najax POS</h1>
                          <p>Hi ${data.user.name ?? ""},</p>
                          <p>Tap the button below to verify your email and activate your 1-month free trial.</p>
                          <a href="${url}" style="display:inline-block;background:#10b981;color:#062a1d;padding:12px 22px;border-radius:8px;font-weight:600;text-decoration:none;margin:18px 0">Verify email</a>
                          <p style="color:#71717a;font-size:12px">If the button doesn't work, paste this link:<br>${url}</p>
                        </div>`,
                text: `Verify your Najax POS email: ${url}`,
            });
        },
    },
    socialProviders: {
        google: {
            clientId: process.env.GOOGLE_CLIENT_ID || "",
            clientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
            // Google OAuth returns directly to the public Better Auth API domain.
            redirectURI: getGoogleCallbackURL(),
            authorizeQuery: {
                prompt: "select_account",
            }
        },
    },
    trustedOrigins: [
        // Production origins (only used when FRONTEND_URL / BETTER_AUTH_URL are
        // explicitly set — e.g. via .env on the deployed environment).
        process.env.FRONTEND_URL || "http://localhost:3000",
        process.env.BETTER_AUTH_URL || "http://localhost:5000",
        // Local dev / Expo dev server origins are *always* trusted so the
        // backend can be developed on any machine without ceremony.
        "http://localhost:3000",
        "http://localhost:5000",
        "http://localhost:8081",  // Expo dev server
        "http://localhost:19006", // Expo web
        "http://10.0.2.2:8081",  // Android emulator → Expo dev server
        // LAN IP for real-device dev (Expo Go on a phone). Set
        // MOBILE_LAN_ORIGIN in your .env to your dev box's IP, e.g.
        // MOBILE_LAN_ORIGIN="http://192.168.1.42:3000" — it will be added
        // to the trusted-origins allow-list at boot.
        ...(process.env.MOBILE_LAN_ORIGIN
            ? [process.env.MOBILE_LAN_ORIGIN]
            : []),
        "najaxapp://",
        "najaxapp://auth/callback",
        "najaxapp://dashboard",
        "najaxapp://(tabs)/dashboard",
        "exp://",
        "exp://*",
    ],
    advanced: {
        cookiePrefix: "najax",
        ...(process.env.NODE_ENV === "production"
            ? {
                crossSubDomainCookies: {
                    enabled: true,
                    domain: "najax.app",
                },
            }
            : {}),
        defaultCookieAttributes: {
            // Must be "none" for cross-subdomain cookies on Railway public suffixes
            sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
            secure: process.env.NODE_ENV === "production",
            httpOnly: true,
        }
    },
    user: {
        additionalFields: {
            activeBusinessId: {
                type: "string",
                required: false,
                input: false,
            }
        }
    },
    debug: true
});
