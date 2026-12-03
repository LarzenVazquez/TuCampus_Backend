import { Request, Response } from "express";
import prisma from "../../lib/prismaClient";
import { Preference } from "mercadopago";
import {
  evaluarSaturacionKDS,
  getUltimaMetricaKDS,
} from "../../services/kdsSaturationService";
import { notificarUsuario } from "../../services/notificationService";
import {
  resolveFrontendBase,
  frontendPaths,
  safeRelativePath,
} from "../../lib/appConfig";
import { inicioDelDiaCampus } from "../../lib/fechas";
import {
  MINUTOS_RESERVA,
  PagoError,
  bloquearOrden,
  confirmarPagoCarrito,
  devolverReserva,
  firmaWebhookValida,
  includeOrdenCompleta,
  liberarReservaCarrito,
  mpClient,
  nuevoCodigoQR,
  obtenerPagoMP,
  serializarOrden,
} from "../../services/pagoService";

const getUserId = (req: Request): string => {
  const id = req.user?.id;
  return Array.isArray(id) ? id[0] : id || "";
};

const paramId = (req: Request): string => {
  const raw = req.params.id;
  return Array.isArray(raw) ? raw[0] : raw;
};

const ESTADOS_ACTIVOS = ["PAGADO", "LISTO"];

const emitirEstado = (req: Request, order: any) => {
  req.app.get("io")?.to(order.userId).emit("order_status_update", {
    orderId: order.id,
    status: order.status,
    tipo: order.tipo,
    tiempoEstimadoMin: order.tiempoEstimadoMin,
    fecha: order.fecha,
    fechaListo: order.fechaListo,
    fechaEntregado: order.fechaEntregado,
  });
};

/** Respuesta común de checkout (Mercado Pago) y beca. */
const respuestaCheckout = (order: any, yaProcesada = false) => ({
  status: "success",
  yaProcesada,
  qrData: order.qrCodeData,
  orderId: order.id,
  tiempoEstimadoMin: order.tiempoEstimadoMin,
  total: Number(order.total),
  order: serializarOrden(order),
});

const recalcularKDS = (req: Request, origen: string) =>
  evaluarSaturacionKDS(req.app.get("io")).catch((err) =>
    console.error(`KDS Saturación (${origen}):`, err.message),
  );

const RE_QR = /^QR-[0-9A-F]{12}$/;

const normalizarQR = (valor: unknown) =>
  (typeof valor === "string" ? valor : Array.isArray(valor) ? String(valor[0] ?? "") : "")
    .trim()
    .toUpperCase();

const ESTATUS_LEGIBLE: Record<string, string> = {
  PAGADO: "En preparación",
  LISTO: "Listo para entregar",
  ENTREGADO: "Entregado",
};

const fechaCorta = (d?: Date | null) =>
  d
    ? d.toLocaleString("es-MX", { timeZone: "America/Mexico_City", dateStyle: "short", timeStyle: "short" })
    : "";

const rechazoEntrega = (o: { status: string; fechaEntregado?: Date | null }) =>
  o.status === "ENTREGADO"
    ? {
        message: `Este pedido ya fue entregado${o.fechaEntregado ? ` (${fechaCorta(o.fechaEntregado)})` : ""}. El código no puede volver a usarse.`,
        status: o.status,
      }
    : {
        message: "El pedido aún no está listo. Espera a que cocina lo marque como listo antes de entregarlo.",
        status: o.status,
      };

/** Detalle que ve el staff al escanear: productos, cantidades, alumno y estatus. */
const detalleQR = (order: any) => ({
  id: order.id,
  qrCodeData: order.qrCodeData,
  status: order.status,
  estatusLegible: ESTATUS_LEGIBLE[order.status] ?? order.status,
  puedeEntregar: order.status === "LISTO",
  aviso: order.status === "LISTO" ? null : rechazoEntrega(order).message,
  tipo: order.tipo,
  total: Number(order.total),
  metodoPago: order.metodoPago,
  fecha: order.fecha,
  fechaListo: order.fechaListo,
  fechaEntregado: order.fechaEntregado,
  tiempoEstimadoMin: order.tiempoEstimadoMin,
  alumno: order.user ? { id: order.user.id, nombre: order.user.nombre, matricula: order.user.matricula } : null,
  items: order.items.map((i: any) => ({
    productId: i.productId,
    nombre: i.nombre,
    cantidad: i.cantidad,
    precio: Number(i.precio),
    imagenUrl: i.product?.imagenUrl ?? null,
  })),
});

const serializarCarrito = (cart: any) => ({
  id: cart?.id ?? null,
  total: Number(cart?.total ?? 0),
  items: (cart?.items || []).map((i: any) => ({
    productId: i.productId,
    nombre: i.nombre,
    precio: Number(i.precio),
    cantidad: i.cantidad,
    imagenUrl: i.product?.imagenUrl ?? null,
    stock: i.product?.stock ?? null,
    estado: i.product?.estado ?? null,
  })),
});

export const orderController = {
  saveCart: async (req: Request, res: Response): Promise<Response> => {
    try {
      const { items } = req.body as { items?: any[] };
      const userId = getUserId(req);

      if (!userId) {
        return res.status(401).json({ message: "Usuario no identificado" });
      }
      if (!Array.isArray(items)) {
        return res
          .status(400)
          .json({ message: "La lista de items es inválida" });
      }

      const cantidades = new Map<string, number>();
      for (const item of items) {
        const productId =
          typeof item?.productId === "string" ? item.productId : null;
        const cantidad = Math.trunc(Number(item?.cantidad));
        if (
          !productId ||
          !Number.isFinite(cantidad) ||
          cantidad < 1 ||
          cantidad > 50
        ) {
          return res
            .status(400)
            .json({ message: "Hay un artículo con cantidad inválida." });
        }
        cantidades.set(productId, (cantidades.get(productId) || 0) + cantidad);
      }

      const productosDB = await prisma.product.findMany({
        where: { id: { in: [...cantidades.keys()] }, tipo: "Cafeteria" },
      });

      const itemsCompletos = [...cantidades.entries()].map(
        ([productId, cantidad]) => {
          const prod = productosDB.find((p) => p.id === productId);
          if (!prod)
            throw new Error(
              `Un producto de tu carrito ya no existe en el catálogo.`,
            );
          return {
            productId,
            cantidad,
            nombre: prod.nombre,
            precio: prod.precio,
          };
        },
      );

      const total = itemsCompletos.reduce(
        (acc, i) => acc + Number(i.precio) * i.cantidad,
        0,
      );

      const existingCart = await prisma.order.findFirst({
        where: { userId, status: "CARRITO" },
      });
      // Si había un pago en curso, el carrito cambió: se devuelve lo apartado
      // y se apartará de nuevo al generar la siguiente preferencia.
      if (existingCart?.reservadoHasta)
        await liberarReservaCarrito(existingCart.id);
      const cart = existingCart
        ? await prisma.order.update({
            where: { id: existingCart.id },
            data: { total, items: { deleteMany: {}, create: itemsCompletos } },
            include: { items: { include: { product: true } } },
          })
        : await prisma.order.create({
            data: {
              userId,
              total,
              status: "CARRITO",
              items: { create: itemsCompletos },
            },
            include: { items: { include: { product: true } } },
          });

      return res
        .status(200)
        .json({ message: "Carrito guardado", cart: serializarCarrito(cart) });
    } catch (error: any) {
      console.error("DEBUG ERROR SAVE CART:", error);
      return res
        .status(400)
        .json({
          message: error.message || "Error al guardar"
        });
    }
  },

  getCart: async (req: Request, res: Response): Promise<void> => {
    try {
      const cart = await prisma.order.findFirst({
        where: { userId: getUserId(req), status: "CARRITO" },
        include: { items: { include: { product: true } } },
      });
      res.json(serializarCarrito(cart));
    } catch (error) {
      res.status(500).json({ message: "Error al obtener carrito" });
    }
  },
  /**
   * POST /orders/create-preference — aparta el stock del carrito guardado y
   * crea la preferencia de Mercado Pago. Los artículos y precios salen de la
   * base de datos, no del cuerpo de la petición.
   */
  createPreference: async (req: Request, res: Response): Promise<void> => {
    const userId = getUserId(req);
    const client = mpClient();
    if (!client) {
      res.status(503).json({
        message: "El pago con Mercado Pago no está configurado en el servidor.",
      });
      return;
    }

    const cart = await prisma.order.findFirst({
      where: { userId, status: "CARRITO" },
      include: { items: true },
    });
    if (!cart || cart.items.length === 0) {
      res.status(400).json({ message: "Tu carrito está vacío." });
      return;
    }

    const hasta = new Date(Date.now() + MINUTOS_RESERVA * 60 * 1000);
    let reservado = false;
    try {
      const { items, total } = await prisma.$transaction(async (tx) => {
        await bloquearOrden(tx, cart.id);
        const actual = await tx.order.findUnique({
          where: { id: cart.id },
          include: { items: true },
        });
        if (!actual || actual.status !== "CARRITO")
          throw new PagoError("Tu carrito ya fue procesado.", 409);
        // Una preferencia anterior sin pagar: se devuelve su reserva y se aparta de nuevo.
        if (actual.reservadoHasta) await devolverReserva(tx, actual);

        const productos = await tx.product.findMany({
          where: { id: { in: actual.items.map((i) => i.productId) } },
        });
        const items = actual.items.map((item) => {
          const p = productos.find((x) => x.id === item.productId);
          if (!p || p.tipo !== "Cafeteria")
            throw new PagoError(`${item.nombre} ya no está en el menú.`);
          if (p.estado === "AGOTADO")
            throw new PagoError(`${p.nombre} no está disponible por ahora.`);
          if (item.cantidad < 1 || item.cantidad > 50)
            throw new PagoError(`Cantidad inválida para ${p.nombre}.`);
          return { item, producto: p };
        });

        for (const { item, producto } of items) {
          const r = await tx.product.updateMany({
            where: { id: item.productId, stock: { gte: item.cantidad } },
            data: {
              stock: { decrement: item.cantidad },
              reservado: { increment: item.cantidad },
            },
          });
          if (r.count === 0)
            throw new PagoError(
              `Stock insuficiente para ${producto.nombre}. Disponibles: ${producto.stock}`,
            );
          await tx.orderItem.updateMany({
            where: { id: item.id },
            data: { precio: producto.precio, nombre: producto.nombre },
          });
        }

        const total = items.reduce(
          (acc, { item, producto }) => acc + Number(producto.precio) * item.cantidad,
          0,
        );
        await tx.order.update({
          where: { id: actual.id },
          data: { total, reservadoHasta: hasta },
        });
        return { items, total };
      });
      reservado = true;

      if (total <= 0) throw new PagoError("El total del carrito no es válido.");

      const base = resolveFrontendBase(req);
      const rutas = (req.body?.returnPaths || {}) as Record<string, unknown>;
      const success = safeRelativePath(rutas.success, frontendPaths.paymentSuccess);
      const failure = safeRelativePath(rutas.failure, frontendPaths.paymentFailure);
      const pending = safeRelativePath(rutas.pending, failure);
      const apiPublica = (process.env.PUBLIC_API_URL || "").replace(/\/+$/, "");

      const result = await new Preference(client).create({
        body: {
          items: items.map(({ item, producto }) => ({
            id: item.productId,
            title: producto.nombre,
            unit_price: Number(producto.precio),
            quantity: item.cantidad,
            currency_id: "MXN",
          })),
          external_reference: cart.id,
          back_urls: {
            success: `${base}${success}`,
            failure: `${base}${failure}`,
            pending: `${base}${pending}`,
          },
          auto_return: "approved",
          // La preferencia caduca junto con la reserva de stock.
          expires: true,
          expiration_date_to: hasta.toISOString(),
          // Sin pagos en efectivo (OXXO, etc.): se acreditan días después,
          // cuando la reserva ya no existe.
          payment_methods: {
            excluded_payment_types: [{ id: "ticket" }, { id: "atm" }],
          },
          ...(apiPublica.startsWith("https://")
            ? { notification_url: `${apiPublica}/api/webhooks/mercadopago` }
            : {}),
        },
      });

      res.json({
        id: result.id,
        preferenceId: result.id,
        url_pago: result.init_point,
        init_point: result.init_point,
        reservadoHasta: hasta,
      });
    } catch (error: any) {
      if (reservado)
        await liberarReservaCarrito(cart.id).catch((e) =>
          console.error("No se pudo liberar la reserva:", e.message),
        );
      if (error instanceof PagoError) {
        res.status(error.status).json({ message: error.message });
        return;
      }
      console.error("Error al crear la preferencia:", error);
      res.status(502).json({ message: "No se pudo iniciar el pago con Mercado Pago." });
    }
  },

  /**
   * POST /orders/checkout  body: { paymentId } — el alumno vuelve de Mercado
   * Pago. El pago se consulta en la API de Mercado Pago; nunca se confía en
   * lo que diga el navegador.
   */
  checkout: async (req: Request, res: Response): Promise<void> => {
    const userId = getUserId(req);
    const paymentId = String(req.body?.paymentId ?? req.body?.payment_id ?? "").trim();
    if (!/^\d{1,24}$/.test(paymentId)) {
      res.status(400).json({
        message: "Falta el comprobante de pago de Mercado Pago.",
      });
      return;
    }
    try {
      const pago = await obtenerPagoMP(paymentId);
      const { order, yaProcesada } = await confirmarPagoCarrito(
        req.app.get("io"),
        pago,
        { userId },
      );
      res.status(yaProcesada ? 200 : 201).json(respuestaCheckout(order, yaProcesada));
    } catch (error: any) {
      if (error instanceof PagoError) {
        if (error.status === 409)
          console.error(`Pago ${paymentId} (usuario ${userId}) sin orden: ${error.message}`);
        res.status(error.status).json({ message: error.message });
        return;
      }
      console.error("Error en checkout:", error);
      res.status(500).json({ message: "Error en checkout" });
    }
  },

  /**
   * POST /api/webhooks/mercadopago — aviso de Mercado Pago. Confirma el
   * pedido aunque el alumno cierre el navegador antes de volver.
   */
  webhookMercadoPago: async (req: Request, res: Response): Promise<void> => {
    const q = req.query as Record<string, unknown>;
    const tipo = String(q.type ?? q.topic ?? req.body?.type ?? "");
    const dataId = String(q["data.id"] ?? req.body?.data?.id ?? q.id ?? "");

    if (tipo !== "payment" || !/^\d{1,24}$/.test(dataId)) {
      res.sendStatus(200);
      return;
    }
    if (!firmaWebhookValida(req, dataId)) {
      res.sendStatus(401);
      return;
    }
    try {
      const pago = await obtenerPagoMP(dataId);
      if (pago.status === "approved" && pago.external_reference)
        await confirmarPagoCarrito(req.app.get("io"), pago);
      res.sendStatus(200);
    } catch (error: any) {
      if (error instanceof PagoError && error.status < 500) {
        console.error(`Webhook MP ${dataId}: ${error.message}`);
        res.sendStatus(200);
        return;
      }
      // 5xx: Mercado Pago reintenta más tarde.
      console.error(`Webhook MP ${dataId}:`, error.message);
      res.sendStatus(500);
    }
  },

  becaCheckout: async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = getUserId(req);
      const { productId } = req.body as { productId?: string };

      if (!productId || typeof productId !== "string") {
        res
          .status(400)
          .json({ message: "Selecciona un platillo del menú del día." });
        return;
      }

      const producto = await prisma.product.findUnique({
        where: { id: productId },
      });
      if (!producto || !producto.esMenuBeca || producto.tipo !== "Cafeteria") {
        res.status(403).json({
          message: "Ese producto no forma parte del menú de beca de hoy.",
        });
        return;
      }

      const resultado = await prisma.$transaction(async (tx) => {
        // Bloquea la fila del alumno: dos peticiones simultáneas no pueden
        // reclamar dos veces la beca del mismo día.
        await tx.$queryRaw`SELECT id FROM "auth"."User" WHERE id = ${userId} FOR UPDATE`;
        const usuario = await tx.user.findUnique({
          where: { id: userId },
          select: { es_becado: true },
        });
        if (!usuario?.es_becado)
          return {
            error: 403,
            message: "Tu cuenta no cuenta con una beca alimenticia activa.",
          } as const;

        const yaReclamoHoy = await tx.order.findFirst({
          where: {
            userId,
            tipo: "Beca",
            status: { not: "CARRITO" },
            fecha: { gte: inicioDelDiaCampus() },
          },
          select: { id: true },
        });
        if (yaReclamoHoy)
          return {
            error: 409,
            message: "Ya reclamaste tu beca alimenticia de hoy. Vuelve mañana.",
          } as const;

        const actualizado = await tx.product.updateMany({
          where: { id: producto.id, stock: { gte: 1 } },
          data: { stock: { decrement: 1 } },
        });
        if (actualizado.count === 0)
          return { error: 409, message: "El menú de beca de hoy ya se agotó." } as const;

        const order = await tx.order.create({
          data: {
            userId,
            status: "PAGADO",
            tipo: "Beca",
            metodoPago: "Beca alimenticia",
            total: 0,
            qrCodeData: nuevoCodigoQR(),
            fecha: new Date(),
            tiempoEstimadoMin: producto.tiempoPrepMin,
            items: {
              create: {
                productId: producto.id,
                nombre: producto.nombre,
                cantidad: 1,
                precio: 0,
              },
            },
          },
          include: includeOrdenCompleta,
        });
        return { order };
      });

      if ("error" in resultado) {
        res.status(resultado.error).json({ message: resultado.message });
        return;
      }
      const { order } = resultado;

      req.app.get("io")?.to("staff").emit("nueva_orden_kds", serializarOrden(order));
      emitirEstado(req, order);
      recalcularKDS(req, "becaCheckout");

      res.status(201).json(respuestaCheckout(order));
    } catch (error: any) {
      console.error("Error al reclamar beca:", error);
      res.status(500).json({ message: "Error al reclamar tu beca" });
    }
  },

  markAsReady: async (req: Request, res: Response): Promise<void> => {
    const orderId = paramId(req);
    if (!orderId) {
      res.status(400).json({ message: "ID no proporcionado" });
      return;
    }

    try {
      const actual = await prisma.order.findUnique({ where: { id: orderId } });
      if (!actual) {
        res.status(404).json({ message: "Orden no encontrada" });
        return;
      }
      if (actual.status !== "PAGADO") {
        res
          .status(409)
          .json({ message: `La orden ya está en estado ${actual.status}.` });
        return;
      }

      const order = await prisma.order.update({
        where: { id: orderId },
        data: { status: "LISTO", fechaListo: new Date() },
        include: includeOrdenCompleta,
      });

      const io = req.app.get("io");
      const mensaje = "¡Tu pedido está listo! Pasa a recogerlo a la cafetería.";
      io?.to(order.userId).emit("orden_lista", { orderId: order.id, mensaje });
      emitirEstado(req, order);
      notificarUsuario(io, order.userId, ` ${mensaje}`, { orderId: order.id });
      recalcularKDS(req, "markAsReady");

      res.json({ message: "Orden lista", order: serializarOrden(order) });
    } catch (error) {
      res.status(500).json({ message: "Error al actualizar" });
    }
  },

  /**
   * GET /orders/qr/:codigo (RQF25) - detalle de la orden al escanear su QR.
   * Solo staff de cafetería o administrador. No modifica la orden.
   */
  getOrderByQR: async (req: Request, res: Response): Promise<void> => {
    try {
      const codigo = normalizarQR(req.params.codigo);
      if (!RE_QR.test(codigo)) {
        res.status(400).json({ message: "El código no tiene el formato de un QR de TuCampus." });
        return;
      }
      const order = await prisma.order.findFirst({
        where: { qrCodeData: codigo, status: { not: "CARRITO" } },
        include: {
          items: { include: { product: { select: { imagenUrl: true } } } },
          user: { select: { id: true, nombre: true, matricula: true } },
        },
      });
      if (!order) {
        res.status(404).json({ message: "No existe un pedido con ese código QR." });
        return;
      }
      res.json(detalleQR(order));
    } catch (error) {
      res.status(500).json({ message: "Error al consultar el pedido" });
    }
  },

  /**
   * POST /orders/verify-qr - entrega la orden. Solo procede si está LISTO;
   * un QR ya entregado no puede reabrir el pedido.
   */
  verifyOrder: async (req: Request, res: Response): Promise<void> => {
    try {
      const qrData = normalizarQR(req.body?.qrData ?? req.body?.qrCodeData);
      if (!qrData) {
        res.status(400).json({ message: "Falta el código QR de la orden." });
        return;
      }

      const pedido = await prisma.order.findFirst({
        where: { qrCodeData: qrData, status: { not: "CARRITO" } },
      });
      if (!pedido) {
        res.status(404).json({ message: "No existe un pedido con ese código QR." });
        return;
      }

      // La condición status = LISTO hace la entrega atómica: dos escaneos
      // simultáneos no pueden entregar el mismo pedido dos veces.
      const entregado = await prisma.order.updateMany({
        where: { id: pedido.id, status: "LISTO" },
        data: { status: "ENTREGADO", fechaEntregado: new Date() },
      });
      if (entregado.count === 0) {
        const actual = await prisma.order.findUnique({ where: { id: pedido.id } });
        res.status(409).json(rechazoEntrega(actual ?? pedido));
        return;
      }

      const order = await prisma.order.findUnique({
        where: { id: pedido.id },
        include: includeOrdenCompleta,
      });

      emitirEstado(req, order);
      recalcularKDS(req, "verifyOrder");

      res.json({
        message: "Entrega confirmada",
        order: serializarOrden(order),
      });
    } catch (error) {
      res.status(500).json({ message: "Error al verificar" });
    }
  },


  getPaidOrders: async (_req: Request, res: Response): Promise<void> => {
    try {
      const orders = await prisma.order.findMany({
        where: { status: "PAGADO" },
        include: includeOrdenCompleta,
        orderBy: { fecha: "asc" },
      });
      res.json(orders.map(serializarOrden));
    } catch (error) {
      res.status(500).json({ message: "Error al cargar las comandas" });
    }
  },

  /** GET /orders/ready — órdenes LISTO esperando ser recogidas (columna del KDS). */
  getReadyOrders: async (_req: Request, res: Response): Promise<void> => {
    try {
      const orders = await prisma.order.findMany({
        where: { status: "LISTO" },
        include: includeOrdenCompleta,
        orderBy: { fechaListo: "asc" },
      });
      res.json(orders.map(serializarOrden));
    } catch (error) {
      res.status(500).json({ message: "Error al cargar las órdenes listas" });
    }
  },
  getOrdenActiva: async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = getUserId(req);
      if (!userId) {
        res.status(401).json({ message: "No autorizado" });
        return;
      }

      const orden = await prisma.order.findFirst({
        where: { userId, status: { in: ESTADOS_ACTIVOS } },
        orderBy: { fecha: "desc" },
        include: { items: { include: { product: true } } },
      });

      res.status(200).json({ ordenActiva: orden ?? null });
    } catch (error: any) {
      res.status(500).json({
        message: "Error al obtener orden activa"
      });
    }
  },

  getMyOrders: async (req: Request, res: Response): Promise<void> => {
    try {
      const orders = await prisma.order.findMany({
        where: { userId: getUserId(req), status: { not: "CARRITO" } },
        include: { items: true },
        orderBy: { fecha: "desc" },
      });
      res.json(orders);
    } catch (error) {
      res.status(500).json({ message: "Error al cargar tus pedidos" });
    }
  },

  getOrderById: async (req: Request, res: Response): Promise<void> => {
    try {
      const order = await prisma.order.findUnique({
        where: { id: paramId(req) },
        include: includeOrdenCompleta,
      });
      const esStaff = req.user?.rol === "A" || req.user?.rol === "A_C";
      if (
        !order ||
        order.status === "CARRITO" ||
        (order.userId !== req.user?.id && !esStaff)
      ) {
        res.status(404).json({ message: "Orden no encontrada" });
        return;
      }
      res.json(serializarOrden(order));
    } catch (error) {
      res.status(500).json({ message: "Error al obtener la orden" });
    }
  },

  getKdsMetrics: async (req: Request, res: Response): Promise<void> => {
    try {
      const io = req.app.get("io");
      const metrica = getUltimaMetricaKDS() ?? (await evaluarSaturacionKDS(io));
      res.json(metrica);
    } catch (error: any) {
      res.status(500).json({
        message: "Error al calcular métricas del KDS"
      });
    }
  },

  getGlobalStats: async (_req: Request, res: Response): Promise<void> => {
    try {
      const hoy = inicioDelDiaCampus();
      const noCarrito = { status: { not: "CARRITO" } };

      const [
        pedidos,
        ingresos,
        ingresosHoy,
        stock,
        enCola,
        listos,
        entregadosHoy,
      ] = await Promise.all([
        prisma.order.count({ where: { ...noCarrito, fecha: { gte: hoy } } }),
        prisma.order.aggregate({ where: noCarrito, _sum: { total: true } }),
        prisma.order.aggregate({
          where: { ...noCarrito, fecha: { gte: hoy } },
          _sum: { total: true },
        }),
        prisma.product.count({
          where: { tipo: "Cafeteria", stock: { lt: 5 } },
        }),
        prisma.order.count({ where: { status: "PAGADO" } }),
        prisma.order.count({ where: { status: "LISTO" } }),
        prisma.order.findMany({
          where: { fecha: { gte: hoy }, fechaListo: { not: null } },
          select: { fecha: true, fechaListo: true },
        }),
      ]);

      const tiempos = entregadosHoy
        .map((o) => (o.fechaListo!.getTime() - o.fecha.getTime()) / 60000)
        .filter((m) => m >= 0 && m < 240);
      const tiempoPromedioMin = tiempos.length
        ? Math.round(
            (tiempos.reduce((a, b) => a + b, 0) / tiempos.length) * 10,
          ) / 10
        : null;

      res.json({
        pedidos,
        ordenesHoy: pedidos,
        ingresos: Number(ingresos._sum.total || 0),
        ingresosHoy: Number(ingresosHoy._sum.total || 0),
        stock,
        stockBajo: stock,
        enCola,
        listos,
        tiempoPromedioMin,
      });
    } catch (error) {
      res.status(500).json({ message: "Error al calcular estadísticas" });
    }
  },
};
