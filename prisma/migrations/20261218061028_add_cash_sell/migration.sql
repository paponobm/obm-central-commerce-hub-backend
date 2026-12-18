-- AlterEnum
ALTER TYPE "PaymentMethod" ADD VALUE 'CASH';

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "isCashSell" BOOLEAN NOT NULL DEFAULT false;
