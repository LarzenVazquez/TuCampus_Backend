/**
 * Fechas en la zona horaria de la cafetería.
 *
 * Render ejecuta el servidor en UTC: `new Date().setHours(0, 0, 0, 0)` marcaba
 * el inicio del día a las 18:00 de Querétaro. Estas funciones calculan la
 * medianoche de México sin depender de la zona horaria del servidor.
 */

export const ZONA_CAMPUS = process.env.TZ_CAMPUS || "America/Mexico_City";

/** Diferencia en minutos entre la hora local de la zona y UTC (México: -360). */
export function offsetMinutos(fecha: Date, zona = ZONA_CAMPUS): number {
  const partes = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zona,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(fecha)
      .map((p) => [p.type, p.value]),
  );
  const comoUTC = Date.UTC(
    Number(partes.year),
    Number(partes.month) - 1,
    Number(partes.day),
    Number(partes.hour),
    Number(partes.minute),
    Number(partes.second),
  );
  const segundosExactos = Math.floor(fecha.getTime() / 1000) * 1000;
  return Math.round((comoUTC - segundosExactos) / 60000);
}

/** Instante (UTC) en que empezó el día actual en la zona del campus. */
export function inicioDelDiaCampus(ahora = new Date(), zona = ZONA_CAMPUS): Date {
  const offset = offsetMinutos(ahora, zona);
  const local = new Date(ahora.getTime() + offset * 60000);
  const medianocheLocal = Date.UTC(
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate(),
  );
  return new Date(medianocheLocal - offset * 60000);
}
