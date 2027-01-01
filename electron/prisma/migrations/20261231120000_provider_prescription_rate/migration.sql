-- Tasa de comisión por receta completa del doctor. Aditivo: null = 5 % por omisión.
ALTER TABLE "ServiceProvider" ADD COLUMN "prescriptionCommissionRate" REAL;
-- Los doctores ya bajados no traen la tasa y el pull es incremental: sin cursor,
-- la siguiente sincronización los vuelve a pedir completos (son unos cuantos).
UPDATE "SyncRun" SET "cursor" = NULL WHERE "entity" = 'serviceProviders';
