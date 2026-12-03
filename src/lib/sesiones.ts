import crypto from "crypto";
import jwt from "jsonwebtoken";
import prisma from "./prismaClient";

/**
 * Tokens de TuCampus.
 *
 * Todos se firman con JWT_SECRET, así que cada uno lleva un "purpose" y el
 * middleware solo acepta los de sesión:
 *
 *   session  -> acceso a la API. Lleva "sid", el id de su fila en auth.Session.
 *               Cerrar sesión, cambiar la contraseña o desactivar la cuenta
 *               borra esa fila y el token deja de servir al instante.
 *   2fa      -> paso intermedio del login con doble factor (5 minutos).
 *   reset    -> enlace de "olvidé mi contraseña" (1 hora, un solo uso).
 *   verify   -> enlace de verificación de correo.
 *
 * El rol y el estado "activo" se leen de la base de datos en cada petición,
 * así que un cambio de rol o una desactivación aplica de inmediato.
 */

export const DURACION_SESION_H = 24;

export type Proposito = "session" | "2fa" | "reset" | "verify";

export interface UsuarioSesion {
  id: string;
  rol: string;
  email: string;
  nombre: string;
  sid?: string;
}

const secreto = () => {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error("JWT_SECRET no está configurado");
  return s;
};

/**
 * Huella corta del hash de la contraseña. Va dentro de los tokens de
 * reset y 2FA: si la contraseña cambia, esos tokens dejan de ser válidos.
 */
export const huellaPassword = (hash: string) =>
  crypto.createHash("sha256").update(hash).digest("hex").slice(0, 16);

export const firmarProposito = (
  payload: Record<string, unknown>,
  purpose: Exclude<Proposito, "session">,
  expiresIn: jwt.SignOptions["expiresIn"],
) => jwt.sign({ ...payload, purpose }, secreto(), { expiresIn });

/** Verifica un token de propósito especial; devuelve null si no es válido o es de otro tipo. */
export const leerProposito = <T = Record<string, any>>(
  token: unknown,
  purpose: Exclude<Proposito, "session">,
): (T & { purpose: string }) | null => {
  if (typeof token !== "string" || !token) return null;
  try {
    const decoded = jwt.verify(token, secreto()) as any;
    return decoded?.purpose === purpose ? decoded : null;
  } catch {
    return null;
  }
};

/** Crea la fila de sesión y devuelve el JWT que la representa. */
export async function crearSesion(user: {
  id: string;
  rol: string;
  email: string;
  nombre: string;
}): Promise<string> {
  const sesion = await prisma.session.create({
    data: {
      userId: user.id,
      token: crypto.randomBytes(32).toString("hex"),
      expira_en: new Date(Date.now() + DURACION_SESION_H * 3600 * 1000),
    },
    select: { id: true },
  });
  return jwt.sign(
    {
      id: user.id,
      rol: user.rol,
      email: user.email,
      nombre: user.nombre,
      sid: sesion.id,
      purpose: "session",
    },
    secreto(),
    { expiresIn: `${DURACION_SESION_H}h` },
  );
}

/**
 * Valida un token de sesión contra la base de datos. Devuelve el usuario
 * con su rol actual, o null si el token no sirve.
 */
export async function verificarSesion(
  raw: unknown,
): Promise<UsuarioSesion | null> {
  if (typeof raw !== "string" || !raw) return null;

  let decoded: any;
  try {
    decoded = jwt.verify(raw, secreto());
  } catch {
    return null;
  }
  // Tokens de reset, 2FA o verificación de correo no abren la API.
  if (!decoded?.id || (decoded.purpose && decoded.purpose !== "session"))
    return null;

  if (decoded.sid) {
    const sesion = await prisma.session.findUnique({
      where: { id: String(decoded.sid) },
      include: {
        user: {
          select: { id: true, rol: true, email: true, nombre: true, activo: true },
        },
      },
    });
    if (
      !sesion ||
      sesion.userId !== decoded.id ||
      sesion.expira_en.getTime() <= Date.now() ||
      !sesion.user?.activo
    )
      return null;
    const { id, rol, email, nombre } = sesion.user;
    return { id, rol: rol.trim(), email, nombre, sid: sesion.id };
  }

  // Tokens emitidos antes de esta versión (sin "sid"). Siguen funcionando
  // hasta que caducan (24 h) para no cerrar la sesión de todos al desplegar,
  // pero ya respetan el rol actual y la desactivación de la cuenta.
  if (!decoded.rol) return null;
  const user = await prisma.user.findUnique({
    where: { id: String(decoded.id) },
    select: { id: true, rol: true, email: true, nombre: true, activo: true },
  });
  if (!user || !user.activo) return null;
  return { id: user.id, rol: user.rol.trim(), email: user.email, nombre: user.nombre };
}

/** Cierra sesiones de un usuario (todas, o todas menos una). */
export async function revocarSesiones(userId: string, excepto?: string) {
  await prisma.session.deleteMany({
    where: excepto ? { userId, NOT: { id: excepto } } : { userId },
  });
}

export async function limpiarSesionesVencidas() {
  const { count } = await prisma.session.deleteMany({
    where: { expira_en: { lt: new Date() } },
  });
  return count;
}
