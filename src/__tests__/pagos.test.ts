import request from "supertest";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import { sessionMock, tokenDePrueba } from "./sesionMock";

const fn = () => jest.fn();
const mockPrisma: any = {
  session: sessionMock(),
  $queryRaw: jest.fn(async () => []),
  $transaction: jest.fn(async (arg: any) =>
    typeof arg === "function" ? arg(mockPrisma) : Promise.all(arg),
  ),
  user: { findUnique: fn(), update: fn() },
  product: { findMany: fn(), findUnique: fn(), updateMany: fn() },
  order: {
    findFirst: fn(),
    findMany: fn(),
    findUnique: fn(),
    update: fn(),
    updateMany: fn(),
    create: fn(),
    count: fn(),
  },
  orderItem: { updateMany: fn() },
  notificacion: { create: fn(), findFirst: fn() },
  activityLog: { create: fn() },
};

jest.mock("../lib/prismaClient", () => ({
  __esModule: true,
  default: mockPrisma,
}));
jest.mock("../lib/emailService", () => ({
  __esModule: true,
  sendEmail: jest.fn(async () => undefined),
}));

const mockPaymentGet = jest.fn();
const mockPreferenceCreate = jest.fn();
jest.mock("mercadopago", () => ({
  __esModule: true,
  MercadoPagoConfig: jest.fn(),
  Payment: jest.fn().mockImplementation(() => ({ get: mockPaymentGet })),
  Preference: jest.fn().mockImplementation(() => ({ create: mockPreferenceCreate })),
}));

import app from "../../app";
import { liberarReservasVencidas } from "../services/pagoService";
import { firmarProposito, huellaPassword } from "../lib/sesiones";
import { inicioDelDiaCampus } from "../lib/fechas";

const ALUMNO = tokenDePrueba("alumno-1", "Al", "Ana Alumna");
const OTRO = tokenDePrueba("alumno-2", "Al", "Otro Alumno");

const emit = jest.fn();
const fakeIo: any = { to: jest.fn(() => ({ emit })), emit: jest.fn() };

const carrito = (extra: Record<string, unknown> = {}) => ({
  id: "cart-1",
  userId: "alumno-1",
  status: "CARRITO",
  total: 100,
  paymentId: null,
  reservadoHasta: new Date(Date.now() + 10 * 60000),
  items: [{ id: "it-1", productId: "p1", nombre: "Torta", cantidad: 2, precio: 50 }],
  ...extra,
});

const pagoAprobado = (extra: Record<string, unknown> = {}) => ({
  id: 123456,
  status: "approved",
  external_reference: "cart-1",
  transaction_amount: 100,
  currency_id: "MXN",
  ...extra,
});

beforeAll(() => {
  process.env.MP_ACCESS_TOKEN = "TEST-token";
  app.set("io", fakeIo);
});

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.MP_WEBHOOK_SECRET;
  mockPrisma.order.count.mockResolvedValue(0);
  mockPrisma.product.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.product.findMany.mockResolvedValue([{ id: "p1", tiempoPrepMin: 8 }]);
  mockPrisma.order.update.mockImplementation(async ({ data }: any) => ({
    ...carrito(),
    ...data,
    user: { id: "alumno-1", nombre: "Ana Alumna" },
  }));
});

describe("Checkout con Mercado Pago (antes se podía pedir sin pagar)", () => {
  it("rechaza el checkout sin comprobante de pago", async () => {
    const res = await request(app)
      .post("/api/orders/checkout")
      .set("Authorization", ALUMNO)
      .send({ metodoPago: "Efectivo" });
    expect(res.status).toBe(400);
    expect(mockPrisma.order.update).not.toHaveBeenCalled();
  });

  it("rechaza un pago que Mercado Pago no aprobó", async () => {
    mockPaymentGet.mockResolvedValue(pagoAprobado({ status: "rejected" }));
    mockPrisma.order.findUnique.mockResolvedValueOnce(null); // paymentId sin usar
    const res = await request(app)
      .post("/api/orders/checkout")
      .set("Authorization", ALUMNO)
      .send({ paymentId: "123456" });
    expect(res.status).toBe(402);
    expect(mockPrisma.order.update).not.toHaveBeenCalled();
  });

  it("rechaza el pago del carrito de otra persona", async () => {
    mockPaymentGet.mockResolvedValue(pagoAprobado());
    mockPrisma.order.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(carrito());
    const res = await request(app)
      .post("/api/orders/checkout")
      .set("Authorization", OTRO)
      .send({ paymentId: "123456" });
    expect(res.status).toBe(403);
    expect(mockPrisma.order.update).not.toHaveBeenCalled();
  });

  it("rechaza un pago que no cubre el total del carrito", async () => {
    mockPaymentGet.mockResolvedValue(pagoAprobado({ transaction_amount: 1 }));
    mockPrisma.order.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(carrito());
    const res = await request(app)
      .post("/api/orders/checkout")
      .set("Authorization", ALUMNO)
      .send({ paymentId: "123456" });
    expect(res.status).toBe(409);
    expect(mockPrisma.order.update).not.toHaveBeenCalled();
  });

  it("un pago válido crea la orden, guarda el paymentId y avisa solo al staff", async () => {
    mockPaymentGet.mockResolvedValue(pagoAprobado());
    mockPrisma.order.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(carrito());
    const res = await request(app)
      .post("/api/orders/checkout")
      .set("Authorization", ALUMNO)
      .send({ paymentId: "123456" });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: "success", yaProcesada: false });
    const data = mockPrisma.order.update.mock.calls[0][0].data;
    expect(data).toMatchObject({
      status: "PAGADO",
      paymentId: "123456",
      reservadoHasta: null,
      metodoPago: "Mercado Pago",
    });
    // Se consume la reserva (no se descuenta el stock dos veces).
    expect(mockPrisma.product.updateMany.mock.calls[0][0].data).toEqual({
      reservado: { decrement: 2 },
    });
    expect(fakeIo.to).toHaveBeenCalledWith("staff");
    expect(fakeIo.emit).not.toHaveBeenCalledWith("nueva_orden_kds", expect.anything());
  });

  it("un pago ya usado devuelve la misma orden a su dueño y no a otros", async () => {
    mockPaymentGet.mockResolvedValue(pagoAprobado());
    const previa = { ...carrito({ status: "PAGADO", paymentId: "123456" }), qrCodeData: "QR-1" };

    mockPrisma.order.findUnique.mockResolvedValueOnce(previa);
    const propio = await request(app)
      .post("/api/orders/checkout")
      .set("Authorization", ALUMNO)
      .send({ paymentId: "123456" });
    expect(propio.status).toBe(200);
    expect(propio.body.yaProcesada).toBe(true);

    mockPrisma.order.findUnique.mockResolvedValueOnce(previa);
    const ajeno = await request(app)
      .post("/api/orders/checkout")
      .set("Authorization", OTRO)
      .send({ paymentId: "123456" });
    expect(ajeno.status).toBe(403);
    expect(mockPrisma.order.update).not.toHaveBeenCalled();
  });
});

describe("Webhook de Mercado Pago", () => {
  it("confirma el pedido aunque el alumno no regrese a la página", async () => {
    mockPaymentGet.mockResolvedValue(pagoAprobado());
    mockPrisma.order.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(carrito());
    const res = await request(app)
      .post("/api/webhooks/mercadopago?type=payment&data.id=123456")
      .send({ type: "payment", data: { id: "123456" } });
    expect(res.status).toBe(200);
    expect(mockPrisma.order.update.mock.calls[0][0].data.status).toBe("PAGADO");
  });

  it("con MP_WEBHOOK_SECRET rechaza avisos sin firma válida", async () => {
    process.env.MP_WEBHOOK_SECRET = "secreto-webhook";
    const res = await request(app)
      .post("/api/webhooks/mercadopago?type=payment&data.id=123456")
      .set("x-signature", "ts=1,v1=falsa")
      .send({});
    expect(res.status).toBe(401);
    expect(mockPaymentGet).not.toHaveBeenCalled();
  });

  it("acepta avisos firmados correctamente", async () => {
    process.env.MP_WEBHOOK_SECRET = "secreto-webhook";
    const v1 = crypto
      .createHmac("sha256", "secreto-webhook")
      .update("id:123456;request-id:req-1;ts:1700;")
      .digest("hex");
    mockPaymentGet.mockResolvedValue(pagoAprobado({ status: "pending" }));
    mockPrisma.order.findUnique.mockResolvedValue(null);
    const res = await request(app)
      .post("/api/webhooks/mercadopago?type=payment&data.id=123456")
      .set("x-signature", `ts=1700,v1=${v1}`)
      .set("x-request-id", "req-1")
      .send({});
    expect(res.status).toBe(200);
    expect(mockPaymentGet).toHaveBeenCalled();
  });
});

describe("Reserva de stock", () => {
  it("create-preference aparta el stock del carrito guardado y caduca", async () => {
    const cart = carrito({ reservadoHasta: null });
    mockPrisma.order.findFirst.mockResolvedValue(cart);
    mockPrisma.order.findUnique.mockResolvedValue(cart);
    mockPrisma.product.findMany.mockResolvedValue([
      { id: "p1", nombre: "Torta", precio: 50, stock: 5, tipo: "Cafeteria", estado: "DISPONIBLE" },
    ]);
    mockPreferenceCreate.mockResolvedValue({ id: "pref-1", init_point: "https://mp/1" });

    const res = await request(app)
      .post("/api/orders/create-preference")
      .set("Authorization", ALUMNO)
      // Lo que mande el cliente se ignora: manda el carrito de la BD.
      .send({ items: [{ productId: "p1", cantidad: 1, precio: 1 }] });

    expect(res.status).toBe(200);
    expect(mockPrisma.product.updateMany.mock.calls[0][0].data).toEqual({
      stock: { decrement: 2 },
      reservado: { increment: 2 },
    });
    const body = mockPreferenceCreate.mock.calls[0][0].body;
    expect(body.external_reference).toBe("cart-1");
    expect(body.items[0]).toMatchObject({ unit_price: 50, quantity: 2 });
    expect(body.expires).toBe(true);
  });

  it("si Mercado Pago falla, devuelve lo apartado", async () => {
    const cart = carrito({ reservadoHasta: null });
    mockPrisma.order.findFirst.mockResolvedValue(cart);
    mockPrisma.order.findUnique
      .mockResolvedValueOnce(cart)
      .mockResolvedValueOnce({ ...cart, reservadoHasta: new Date() });
    mockPrisma.product.findMany.mockResolvedValue([
      { id: "p1", nombre: "Torta", precio: 50, stock: 5, tipo: "Cafeteria", estado: "DISPONIBLE" },
    ]);
    mockPreferenceCreate.mockRejectedValue(new Error("MP caído"));

    const res = await request(app)
      .post("/api/orders/create-preference")
      .set("Authorization", ALUMNO)
      .send({});
    expect(res.status).toBe(502);
    const devolucion = mockPrisma.product.updateMany.mock.calls.find(
      (c: any) => c[0].data.stock?.increment === 2,
    );
    expect(devolucion).toBeDefined();
  });

  it("el cron libera las reservas vencidas", async () => {
    const vencido = carrito({ reservadoHasta: new Date(Date.now() - 60000) });
    mockPrisma.order.findMany.mockResolvedValue([{ id: "cart-1" }]);
    mockPrisma.order.findUnique.mockResolvedValue(vencido);
    const liberados = await liberarReservasVencidas();
    expect(liberados).toBe(1);
    expect(mockPrisma.product.updateMany).toHaveBeenCalledWith({
      where: { id: "p1", reservado: { gte: 2 } },
      data: { stock: { increment: 2 }, reservado: { decrement: 2 } },
    });
    expect(mockPrisma.order.update).toHaveBeenCalledWith({
      where: { id: "cart-1" },
      data: { reservadoHasta: null },
    });
  });
});

describe("Sesiones y tokens", () => {
  const usuarioBD = {
    id: "alumno-1",
    rol: "Al",
    email: "a@test.mx",
    nombre: "Ana",
    activo: true,
    password: "$2b$10$hashdeprueba",
  };

  it("un token de restablecer contraseña no sirve como sesión", async () => {
    const reset = firmarProposito({ id: "alumno-1", ph: "x" }, "reset", "1h");
    const res = await request(app)
      .get("/api/orders/me")
      .set("Authorization", `Bearer ${reset}`);
    expect(res.status).toBe(403);
  });

  it("una sesión cerrada deja de funcionar", async () => {
    const token = jwt.sign(
      { id: "alumno-1", rol: "Al", sid: "sid-cerrada", purpose: "session" },
      process.env.JWT_SECRET as string,
    );
    const res = await request(app)
      .get("/api/orders/me")
      .set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(403);
  });

  it("un token antiguo de una cuenta desactivada ya no entra", async () => {
    const antiguo = jwt.sign(
      { id: "alumno-1", rol: "Al", email: "a@test.mx", nombre: "Ana" },
      process.env.JWT_SECRET as string,
    );
    mockPrisma.user.findUnique.mockResolvedValueOnce({ ...usuarioBD, activo: false });
    const res = await request(app)
      .get("/api/orders/me")
      .set("Authorization", `Bearer ${antiguo}`);
    expect(res.status).toBe(403);
  });

  it("el rol se toma de la base de datos, no del token", async () => {
    const antiguo = jwt.sign(
      { id: "alumno-1", rol: "A_C", email: "a@test.mx", nombre: "Ana" },
      process.env.JWT_SECRET as string,
    );
    mockPrisma.user.findUnique.mockResolvedValueOnce(usuarioBD); // ya no es cocina
    const res = await request(app)
      .get("/api/orders/kitchen")
      .set("Authorization", `Bearer ${antiguo}`);
    expect(res.status).toBe(403);
  });

  it("el enlace de restablecer contraseña es de un solo uso", async () => {
    const reset = firmarProposito(
      { id: "alumno-1", ph: huellaPassword("hash-anterior") },
      "reset",
      "1h",
    );
    mockPrisma.user.findUnique.mockResolvedValueOnce({
      id: "alumno-1",
      password: "hash-nuevo", // la contraseña ya cambió con este enlace
    });
    const res = await request(app)
      .post("/api/auth/reset-password")
      .send({ token: reset, newPassword: "OtraClave123" });
    expect(res.status).toBe(400);
    expect(mockPrisma.user.update).not.toHaveBeenCalled();
  });
});

describe("Doble factor (2FA)", () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { authenticator } = require("otplib");
  const secret = authenticator.generateSecret();
  const usuario2FA = {
    id: "alumno-1",
    rol: "Al",
    email: "a@test.mx",
    nombre: "Ana",
    activo: true,
    password: "hash-actual",
    two_factor_enabled: true,
    two_factor_secret: secret,
    userFiles: [],
  };

  it("ya no basta con el userId: exige el token del paso de la contraseña", async () => {
    const res = await request(app)
      .post("/api/auth/verify-2fa")
      .send({ userId: "alumno-1", code: authenticator.generate(secret) });
    expect(res.status).toBe(400);
    expect(mockPrisma.session.create).not.toHaveBeenCalled();
  });

  it("con el token temporal y el código correcto abre sesión", async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce(usuario2FA);
    const tempToken = firmarProposito(
      { id: "alumno-1", ph: huellaPassword("hash-actual") },
      "2fa",
      "5m",
    );
    const res = await request(app)
      .post("/api/auth/verify-2fa")
      .send({ tempToken, code: authenticator.generate(secret) });
    expect(res.status).toBe(200);
    expect(res.body.token).toBeTruthy();
    expect(mockPrisma.session.create).toHaveBeenCalled();
  });

  it("un token de sesión no sirve como token temporal de 2FA", async () => {
    const res = await request(app)
      .post("/api/auth/verify-2fa")
      .send({ tempToken: ALUMNO.split(" ")[1], code: authenticator.generate(secret) });
    expect(res.status).toBe(401);
  });
});

describe("Hora de México", () => {
  it("el día empieza a medianoche de México aunque el servidor esté en UTC", () => {
    // 2 de diciembre, 21:00 en Querétaro = 3 de diciembre 03:00 UTC.
    const inicio = inicioDelDiaCampus(new Date("2026-12-03T03:00:00Z"));
    expect(inicio.toISOString()).toBe("2026-12-02T06:00:00.000Z");
  });

  it("a las 00:30 de México ya es el día nuevo", () => {
    const inicio = inicioDelDiaCampus(new Date("2026-12-03T06:30:00Z"));
    expect(inicio.toISOString()).toBe("2026-12-03T06:00:00.000Z");
  });
});
