-- Add the `issuer` column required by Better Auth 1.5+ on the Account model.
-- Without it, sign-up attempts fail with
--   "Unknown argument `issuer`. Available options are marked with ?."
-- because the @better-auth/prisma-adapter calls `account.create({ data: { issuer, ... } })`.

-- AlterTable
ALTER TABLE "Account" ADD COLUMN "issuer" TEXT;
