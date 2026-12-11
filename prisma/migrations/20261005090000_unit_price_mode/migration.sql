-- Existing explicit prices remain manual; new units opt in to automatic pricing.
ALTER TABLE "ProductUnit" ADD COLUMN "priceMode" TEXT NOT NULL DEFAULT 'MANUAL';
