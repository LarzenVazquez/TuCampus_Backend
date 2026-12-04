-- Datos académicos y estudio socioeconómico familiar del formulario oficial UTEQ.
-- Idempotente: se puede ejecutar directo en el SQL Editor de Neon.
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "grupo" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "cuatrimestreCursa" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "carrera" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "personasDependen" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "horasTrabajoSustento" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "tipoTrabajoSustento" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "ingresoSustento" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "quienSustenta" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "ocupacionSustento" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "vivienda" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "personasCasa" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "habitaciones" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "ubicacionVivienda" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "bienes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "nivelColonia" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "transporte" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
