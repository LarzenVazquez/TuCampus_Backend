-- Verificación de pagos de Mercado Pago y reservas de stock con vencimiento.
-- Idempotente (IF NOT EXISTS): se puede ejecutar sobre la base de Neon existente.
ALTER TABLE "business"."Order" ADD COLUMN IF NOT EXISTS "paymentId" TEXT;
ALTER TABLE "business"."Order" ADD COLUMN IF NOT EXISTS "reservadoHasta" TIMESTAMP(3);

CREATE UNIQUE INDEX IF NOT EXISTS "Order_paymentId_key" ON "business"."Order"("paymentId");
CREATE INDEX IF NOT EXISTS "Order_status_reservadoHasta_idx" ON "business"."Order"("status", "reservadoHasta");

-- Las sesiones ahora se registran en auth."Session" (para poder revocarlas).
CREATE INDEX IF NOT EXISTS "Session_userId_idx" ON "auth"."Session"("userId");
CREATE INDEX IF NOT EXISTS "Session_expira_en_idx" ON "auth"."Session"("expira_en");
