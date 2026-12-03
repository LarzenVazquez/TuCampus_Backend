import { Request, Response, NextFunction } from "express";
import { verificarSesion } from "../lib/sesiones";

/**
 * Exige un token de sesión válido. El token se comprueba contra auth.Session
 * y el rol se toma de la base de datos (no del token), así que cerrar sesión,
 * desactivar una cuenta o cambiarle el rol tiene efecto inmediato.
 */
export const verifyToken = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1];

  if (!token) {
    res
      .status(401)
      .json({ error: "Acceso denegado: No se proporcionó un token" });
    return;
  }

  try {
    const usuario = await verificarSesion(token);
    if (!usuario) {
      res.status(403).json({ error: "Token inválido o expirado" });
      return;
    }
    req.user = usuario;
    next();
  } catch (error) {
    next(error);
  }
};
export const hasRole =
  (...roles: string[]) =>
  (req: Request, res: Response, next: NextFunction): void => {
    const rol = req.user?.rol?.trim();
    if (req.user && rol && roles.includes(rol)) {
      next();
      return;
    }
    res.status(403).json({
      error: `Acceso denegado: Se requiere rol ${roles.join(" o ")}`,
    });
  };

export const isAdmin = hasRole("A");
export const isAdminC = hasRole("A_C");
export const isStaff = hasRole("A", "A_C");
export const isSeller = hasRole("A_V", "A");
export const isAlumno = hasRole("Al");
