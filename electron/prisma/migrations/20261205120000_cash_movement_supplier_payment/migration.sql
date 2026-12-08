-- Pago a proveedor desde la caja (SPEC 72). Todo aditivo: los movimientos
-- existentes no son pagos a proveedor (columnas en null).
ALTER TABLE "CashMovement" ADD COLUMN "supplierInvoiceId" TEXT;
ALTER TABLE "CashMovement" ADD COLUMN "supplierPaymentMethod" TEXT;
ALTER TABLE "CashMovement" ADD COLUMN "supplierInvoiceFolio" TEXT;
ALTER TABLE "CashMovement" ADD COLUMN "supplierName" TEXT;
ALTER TABLE "CashMovement" ADD COLUMN "supplierReference" TEXT;
ALTER TABLE "CashMovement" ADD COLUMN "idempotencyKey" TEXT;
