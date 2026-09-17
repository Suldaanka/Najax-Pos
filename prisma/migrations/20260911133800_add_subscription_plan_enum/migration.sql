-- Keep the database enum in sync with Prisma's SubscriptionPlan field.
CREATE TYPE "SubscriptionPlan" AS ENUM ('FREE', 'BASIC', 'MIDDLE', 'PREMIUM');

ALTER TABLE "Subscription"
ALTER COLUMN "plan" TYPE "SubscriptionPlan"
USING "plan"::"SubscriptionPlan";
