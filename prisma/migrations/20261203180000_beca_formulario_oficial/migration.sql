-- Formulario oficial UTEQ de "Solicitud de Beca Alimenticia".
-- Idempotente: se puede ejecutar directo en el SQL Editor de Neon.
ALTER TABLE "business"."SolicitudBeca" ALTER COLUMN "motivo" SET DEFAULT '';
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "cuatrimestre" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "nombreCompleto" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "domicilio" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "edad" INTEGER;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "estadoCivil" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "genero" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "trabaja" BOOLEAN;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "ingresoMensual" DECIMAL(10,2);
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "actividadExtraclase" BOOLEAN;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "viveCon" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "sustentoPrincipal" TEXT;
ALTER TABLE "business"."SolicitudBeca" ADD COLUMN IF NOT EXISTS "documentosEntregados" BOOLEAN NOT NULL DEFAULT false;
