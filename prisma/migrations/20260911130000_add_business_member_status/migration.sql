-- Add the membership lifecycle status required by the Prisma schema.
CREATE TYPE "BusinessMemberStatus" AS ENUM ('PENDING', 'ACTIVE', 'SUSPENDED');

ALTER TABLE "BusinessMember"
ADD COLUMN "status" "BusinessMemberStatus" NOT NULL DEFAULT 'ACTIVE';
