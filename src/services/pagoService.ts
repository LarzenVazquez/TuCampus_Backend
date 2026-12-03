import crypto from "crypto";
import { Request } from "express";
import { Server } from "socket.io";
import { MercadoPagoConfig, Payment } from "mercadopago";
import prisma from "../lib/prismaClient";
import { evaluarSaturacionKDS } from "./kdsSaturationService";

/**
 * Pagos de la cafetería con Mercado Pago.
 *
 * Flujo:
 *  1. /orders/create-preference aparta el stock del carrito (stock -> reservado)
 *     hasta `reservadoHasta` y crea la preferencia con external_reference =
 *     id del carrito.
 *  2. Mercado Pago avisa por webhook y/o el alumno vuelve a /confirmacion.
 *     En ambos casos se consulta el pago en la API de Mercado Pago y se
 *     llama a confirmarPagoCarrito(): el pago debe estar aprobado, ser de
 *     ESTE carrito, cubrir su total y no haberse usado antes.
 *  3. Si nadie paga, liberarReservasVencidas() (cron cada minuto) devuelve
 *     el stock apartado.
 */

export const MINUTOS_RESERVA = Math.min(
  Math.max(Number(process.env.RESERVA_MINUTOS) || 20, 5),
  120,
);

export class PagoError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

export interface PagoMP {
  id?: number | string;
  status?: string;
  external_reference?: string | null;
  transaction_amount?: number;
  currency_id?: string;
}

export const mpClient = () =>
  process.env.MP_ACCESS_TOKEN
    ? new MercadoPagoConfig({ accessToken: process.env.MP_ACCESS_TOKEN })
    : null;

export async function obtenerPagoMP(paymentId: string): Promise<PagoMP> {
  const client = mpClient();
  if (!client)
    throw new PagoError(
      "El pago con Mercado Pago no está configurado en el servidor.",
      503,
    );
  try {
    return (await new Payment(client).get({ id: paymentId })) as PagoMP;
  } catch {
    throw new PagoError("No se pudo verificar el pago con Mercado Pago.", 502);
  }
}

export const nuevoCodigoQR = () =>
  "QR-" + crypto.randomBytes(6).toString("hex").toUpperCase();

export const includeOrdenCompleta = {
  items: true,
  user: { select: { id: true, nombre: true } },
} as const;

export const serializarOrden = (order: any) => {
  if (!order) return order;
  const { user, ...resto } = order;
  return {
    ...resto,
    usuario: user?.nombre,
    usuarioNombre: user?.nombre,
  };
};

export const calcularTiempoEstimado = (
  items: { productId: string; cantidad: number }[],
  productos: { id: string; tiempoPrepMin: number }[],
): number => {
  let base = 0;
  let totalArticulos = 0;
  for (const item of items) {
    const producto = productos.find((p) => p.id === item.productId);
    base = Math.max(base, producto?.tiempoPrepMin ?? 8);
    totalArticulos += item.cantidad;
  }
  return Math.round(base + Math.max(0, totalArticulos - 1) * 1.5);
};

/** Bloquea la fila de la orden dentro de una transacción. */
export const bloquearOrden = (tx: any, orderId: string) =>
  tx.$queryRaw`SELECT id FROM "business"."Order" WHERE id = ${orderId} FOR UPDATE`;

/** Devuelve al stock lo que el carrito tenía apartado (dentro de una transacción). */
export async function devolverReserva(
  tx: any,
  cart: { id: string; items: { productId: string; cantidad: number }[] },
) {
  for (const item of cart.items) {
    const r = await tx.product.updateMany({
      where: { id: item.productId, reservado: { gte: item.cantidad } },
      data: {
        stock: { increment: item.cantidad },
        reservado: { decrement: item.cantidad },
      },
    });
    if (r.count === 0)
      console.warn(
        `Reserva inconsistente: producto ${item.productId} (carrito ${cart.id})`,
      );
  }
  await tx.order.update({
    where: { id: cart.id },
    data: { reservadoHasta: null },
  });
}

/** Libera la reserva de un carrito si la tiene (p. ej. al modificarlo). */
export async function liberarReservaCarrito(cartId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await bloquearOrden(tx, cartId);
    const cart = await tx.order.findUnique({
      where: { id: cartId },
      include: { items: true },
    });
    if (cart && cart.status === "CARRITO" && cart.reservadoHasta)
      await devolverReserva(tx, cart);
  });
}

/** Cron: devuelve el stock de los carritos cuya reserva ya venció. */
export async function liberarReservasVencidas(): Promise<number> {
  const vencidos = await prisma.order.findMany({
    where: { status: "CARRITO", reservadoHasta: { lt: new Date() } },
    select: { id: true },
    take: 100,
  });
  let liberados = 0;
  for (const { id } of vencidos) {
    await prisma.$transaction(async (tx) => {
      await bloquearOrden(tx, id);
      const cart = await tx.order.findUnique({
        where: { id },
        include: { items: true },
      });
      // Se vuelve a comprobar con la fila bloqueada: el pago pudo confirmarse
      // mientras tanto.
      if (
        cart &&
        cart.status === "CARRITO" &&
        cart.reservadoHasta &&
        cart.reservadoHasta.getTime() < Date.now()
      ) {
        await devolverReserva(tx, cart);
        liberados++;
      }
    });
  }
  return liberados;
}

const emitirEstado = (io: Server | undefined, order: any) => {
  io?.to(order.userId).emit("order_status_update", {
    orderId: order.id,
    status: order.status,
    tipo: order.tipo,
    tiempoEstimadoMin: order.tiempoEstimadoMin,
    fecha: order.fecha,
    fechaListo: order.fechaListo,
    fechaEntregado: order.fechaEntregado,
  });
};

/**
 * Convierte en orden PAGADO el carrito al que pertenece un pago aprobado.
 * Idempotente: si el pago ya se usó para esa misma orden, la devuelve.
 *
 * @param userId si se indica (retorno del navegador), el carrito debe ser de
 *               ese usuario. El webhook no lo indica.
 */
export async function confirmarPagoCarrito(
  io: Server | undefined,
  pago: PagoMP,
  opciones: { userId?: string } = {},
): Promise<{ order: any; yaProcesada: boolean }> {
  const paymentId = pago.id != null ? String(pago.id) : "";
  if (!paymentId) throw new PagoError("Pago de Mercado Pago inválido.");

  const previa = await prisma.order.findUnique({
    where: { paymentId },
    include: includeOrdenCompleta,
  });
  if (previa) {
    if (opciones.userId && previa.userId !== opciones.userId)
      throw new PagoError("Este pago pertenece a otra cuenta.", 403);
    return { order: previa, yaProcesada: true };
  }

  if (pago.status !== "approved")
    throw new PagoError("Mercado Pago no ha aprobado este pago.", 402);

  const cartId = pago.external_reference;
  if (!cartId)
    throw new PagoError("El pago no corresponde a ningún pedido de TuCampus.");

  const resultado = await prisma.$transaction(async (tx) => {
    await bloquearOrden(tx, cartId);
    const cart = await tx.order.findUnique({
      where: { id: cartId },
      include: { items: true },
    });
    if (!cart) throw new PagoError("No se encontró el pedido de este pago.", 404);
    if (opciones.userId && cart.userId !== opciones.userId)
      throw new PagoError("Este pago pertenece a otra cuenta.", 403);

    if (cart.status !== "CARRITO") {
      if (cart.paymentId === paymentId) {
        const order = await tx.order.findUnique({
          where: { id: cart.id },
          include: includeOrdenCompleta,
        });
        return { order, yaProcesada: true };
      }
      throw new PagoError("Este pedido ya fue pagado con otro movimiento.", 409);
    }
    if (cart.items.length === 0)
      throw new PagoError("El carrito de este pago está vacío.", 409);

    if (pago.currency_id && pago.currency_id !== "MXN")
      throw new PagoError("La moneda del pago no es válida.", 409);
    if (Number(pago.transaction_amount ?? 0) + 0.01 < Number(cart.total))
      throw new PagoError(
        "El monto pagado no cubre el total del carrito. Contacta a la cafetería.",
        409,
      );

    for (const item of cart.items) {
      const desdeReserva = cart.reservadoHasta
        ? await tx.product.updateMany({
            where: { id: item.productId, reservado: { gte: item.cantidad } },
            data: { reservado: { decrement: item.cantidad } },
          })
        : { count: 0 };
      if (desdeReserva.count === 0) {
        const descontado = await tx.product.updateMany({
          where: { id: item.productId, stock: { gte: item.cantidad } },
          data: { stock: { decrement: item.cantidad } },
        });
        if (descontado.count === 0)
          throw new PagoError(
            `Tu pago se recibió, pero ya no hay stock de ${item.nombre}. ` +
              "Acude a la cafetería o escríbenos en Contacto para tu reembolso.",
            409,
          );
      }
    }

    const productos = await tx.product.findMany({
      where: { id: { in: cart.items.map((i) => i.productId) } },
      select: { id: true, tiempoPrepMin: true },
    });

    const order = await tx.order.update({
      where: { id: cart.id },
      data: {
        status: "PAGADO",
        metodoPago: "Mercado Pago",
        paymentId,
        reservadoHasta: null,
        qrCodeData: nuevoCodigoQR(),
        fecha: new Date(),
        tiempoEstimadoMin: calcularTiempoEstimado(cart.items, productos),
      },
      include: includeOrdenCompleta,
    });
    return { order, yaProcesada: false };
  });

  if (!resultado.yaProcesada) {
    const order = resultado.order;
    await prisma.product.updateMany({
      where: {
        id: { in: order.items.map((i: any) => i.productId) },
        stock: { lte: 0 },
      },
      data: { estado: "AGOTADO" },
    });
    io?.to("staff").emit("nueva_orden_kds", serializarOrden(order));
    emitirEstado(io, order);
    evaluarSaturacionKDS(io).catch((err) =>
      console.error("KDS Saturación (pago):", err.message),
    );
  }
  return resultado;
}

/**
 * Valida la firma "x-signature" de los webhooks de Mercado Pago
 * (solo si MP_WEBHOOK_SECRET está configurada).
 */
export function firmaWebhookValida(req: Request, dataId: string): boolean {
  const secreto = process.env.MP_WEBHOOK_SECRET;
  if (!secreto) return true;
  const firma = String(req.headers["x-signature"] || "");
  const requestId = String(req.headers["x-request-id"] || "");
  const partes = Object.fromEntries(
    firma.split(",").map((p) => p.trim().split("=", 2) as [string, string]),
  );
  if (!partes.ts || !partes.v1) return false;
  const id = /^[a-z0-9]+$/i.test(dataId) ? dataId.toLowerCase() : dataId;
  const manifiesto = `id:${id};request-id:${requestId};ts:${partes.ts};`;
  const esperado = crypto
    .createHmac("sha256", secreto)
    .update(manifiesto)
    .digest("hex");
  const a = Buffer.from(esperado);
  const b = Buffer.from(String(partes.v1));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
