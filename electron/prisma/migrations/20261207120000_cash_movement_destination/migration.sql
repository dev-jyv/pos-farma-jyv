-- Retiros de caja con destino (SPEC 73). Todo aditivo: los movimientos
-- existentes no tienen destino (columnas en null; el servidor los lee como antes).
ALTER TABLE "CashMovement" ADD COLUMN "destination" TEXT;
ALTER TABLE "CashMovement" ADD COLUMN "bankAccountId" TEXT;
ALTER TABLE "CashMovement" ADD COLUMN "bankAccountName" TEXT;
