-- AlterEnum
ALTER TYPE "PaymentMethod" ADD VALUE 'PAYROLL';

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "employeeSellUserId" TEXT,
ADD COLUMN     "isEmployeeSell" BOOLEAN NOT NULL DEFAULT false;

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_employeeSellUserId_fkey" FOREIGN KEY ("employeeSellUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
