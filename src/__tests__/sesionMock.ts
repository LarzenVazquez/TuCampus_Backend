import jwt from "jsonwebtoken";

/**
 * Sesiones simuladas para las pruebas: el middleware valida cada token
 * contra auth.Session, así que cada token de prueba registra su sesión aquí
 * y `buscarSesion` hace de prisma.session.findUnique.
 */
const sesiones = new Map<string, any>();

export const tokenDePrueba = (id: string, rol: string, nombre = "Test") => {
  const sid = `sid-${id}-${rol}`;
  const email = `${id}@test.mx`;
  sesiones.set(sid, {
    id: sid,
    userId: id,
    expira_en: new Date(Date.now() + 3600 * 1000),
    user: { id, rol, email, nombre, activo: true },
  });
  return `Bearer ${jwt.sign(
    { id, rol, email, nombre, sid, purpose: "session" },
    process.env.JWT_SECRET as string,
  )}`;
};

export const buscarSesion = async (args: { where: { id: string } }) =>
  sesiones.get(args.where.id) ?? null;

/** Modelo session para el mock de Prisma. */
export const sessionMock = () => ({
  findUnique: jest.fn(buscarSesion),
  create: jest.fn(async () => ({ id: "sid-nueva" })),
  deleteMany: jest.fn(async () => ({ count: 0 })),
});
