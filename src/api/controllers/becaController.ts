import { Request, Response } from "express";
import prisma from "../../lib/prismaClient";
import { sendEmail } from "../../lib/emailService";
import { notificarUsuario } from "../../services/notificationService";

/**
 * RQF24 - Solicitud de beca alimenticia.
 *  - El alumno llena el formulario oficial de la UTEQ ("Solicitud de Beca
 *    Alimenticia"): datos personales, situación laboral y económica, con
 *    quién vive y su principal sustento.
 *  - Después debe entregar documentos y fotografía según la convocatoria;
 *    el administrador marca "documentos entregados" antes de aprobar.
 *  - Solo puede tener una solicitud "Pendiente" a la vez.
 *  - Solo el Super Administrador (rol A) aprueba o rechaza.
 *  - Al aprobar se activa es_becado; en ambos casos se notifica al alumno.
 */

export const ESTATUS_SOLICITUD = [
  "Pendiente",
  "Aprobada",
  "Rechazada",
] as const;

/** Opciones del formulario oficial (deben coincidir con el frontend). */
export const OPCIONES_BECA = {
  estadoCivil: ["Casado(a)", "Soltero(a)", "U. Libre"],
  genero: ["Mujer", "Hombre"],
  viveCon: [
    "Padre/Madre/Hnos",
    "Madre/Hnos",
    "Padre/Hnos",
    "Hermanos",
    "Conyuge",
    "Solo",
    "Otras personas",
  ],
  sustentoPrincipal: [
    "Padre",
    "Madre",
    "Hermanos",
    "Yo mismo",
    "Conyuge",
    "Otras personas",
  ],
  cuatrimestreCursa: ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11"],
  personasDependen: ["1-2", "3-5", "6 o más"],
  horasTrabajoSustento: [
    "Menos de 10",
    "De 11 a 20",
    "De 21 a 30",
    "De 31 a 40",
    "Más de 40",
  ],
  tipoTrabajoSustento: ["Permanente", "Temporal", "Desempleado"],
  ingresoSustento: [
    "Menor a $8,000",
    "De $8,001 a $12,000",
    "De $12,001 a $16,000",
    "De $16,001 a $20,000",
    "Más de $20,001",
  ],
  vivienda: [
    "Es propia",
    "Se está pagando",
    "Es rentada",
    "Es de un familiar",
    "Otro",
  ],
  personasCasa: ["1", "2", "3", "4", "5", "Más de 5"],
  habitaciones: ["1", "2", "3", "4", "Otro"],
  ubicacionVivienda: ["Zona urbana", "Zona rural"],
  bienes: [
    "Computadora",
    "Tablet - iPad",
    "TV de paga",
    "Teléfono celular en plan",
    "Automóvil",
  ],
  nivelColonia: ["Bajo", "Medio bajo", "Medio", "Medio alto", "Alto"],
  transporte: [
    "Automóvil",
    "Motocicleta",
    "Bicicleta",
    "Transporte público",
    "Otro",
  ],
} as const;

/** Cuatrimestre de la convocatoria vigente (BECA_CUATRIMESTRE en Render). */
export const cuatrimestreVigente = () =>
  (process.env.BECA_CUATRIMESTRE || "Enero-Abril 2027").trim();

const RE_MATRICULA = /^[A-Za-z0-9]{5,20}$/;
const RE_CORREO = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RE_NOMBRE = /^[A-Za-zÁÉÍÓÚÜÑáéíóúüñ' .-]{5,150}$/;

const texto = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const unEspacio = (v: string) => v.replace(/\s+/g, " ");

/** Acepta true/false, "Si"/"Sí"/"No" o "true"/"false". */
const siNo = (v: unknown): boolean | null => {
  if (typeof v === "boolean") return v;
  const t = texto(v).toLowerCase();
  if (["si", "sí", "true"].includes(t)) return true;
  if (["no", "false"].includes(t)) return false;
  return null;
};

/** Celular mexicano: 10 dígitos (se aceptan espacios, guiones y prefijo +52). */
const celular = (v: unknown): string | null => {
  let d = texto(v).replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("52")) d = d.slice(2);
  return /^\d{10}$/.test(d) ? d : null;
};

const opcion = <T extends readonly string[]>(lista: T, v: unknown) =>
  (lista as readonly string[]).includes(texto(v)) ? texto(v) : null;
/**
 * Opción de lista cerrada. Si la lista incluye "Otro", también se acepta
 * "Otro: <texto>" (1 a 60 caracteres), como el campo "Otro:" del formulario.
 */
const opcionOtro = (lista: readonly string[], v: unknown): string | null => {
  const t = unEspacio(texto(v));
  if (t !== "Otro" && lista.includes(t)) return t;
  const m = /^Otro:\s*(.{1,60})$/.exec(t);
  return m && lista.includes("Otro") ? `Otro: ${m[1].trim()}` : null;
};

/** Casillas de selección múltiple: al menos una y todas válidas. */
const variasOpciones = (
  lista: readonly string[],
  v: unknown,
): string[] | null => {
  if (!Array.isArray(v) || v.length === 0 || v.length > 10) return null;
  const out = v.map((x) => opcionOtro(lista, x));
  if (out.some((x) => x === null)) return null;
  return [...new Set(out as string[])];
};

const RE_GRUPO = /^[A-Za-z0-9ÁÉÍÓÚÜÑáéíóúüñ .-]{1,20}$/;
const html = (v: string) =>
  v
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const usuarioSelect = {
  select: {
    id: true,
    nombre: true,
    email: true,
    matricula: true,
    es_becado: true,
  },
} as const;

class SolicitudActiva extends Error {}

export const becaController = {
  /** POST /api/becas/solicitudes */
  crear: async (req: Request, res: Response): Promise<void> => {
    const userId = req.user!.id;
    const body = req.body ?? {};
    const matricula = texto(body.matricula);
    const correo = texto(body.correo).toLowerCase();
    const motivo = texto(body.motivo);
    const nombreCompleto = unEspacio(texto(body.nombreCompleto));
    const domicilio = unEspacio(texto(body.domicilio));
    const telefono = celular(body.telefono);
    const edad = Number(body.edad);
    const estadoCivil = opcion(OPCIONES_BECA.estadoCivil, body.estadoCivil);
    const genero = opcion(OPCIONES_BECA.genero, body.genero);
    const trabaja = siNo(body.trabaja);
    const ingresoTexto = String(body.ingresoMensual ?? "").replace(/[$,\s]/g, "");
    const ingresoMensual = ingresoTexto === "" ? NaN : Number(ingresoTexto);
    const actividadExtraclase = siNo(body.actividadExtraclase);
    const viveCon = opcion(OPCIONES_BECA.viveCon, body.viveCon);
    const sustentoPrincipal = opcion(
      OPCIONES_BECA.sustentoPrincipal,
      body.sustentoPrincipal,
    );

    // --- Datos académicos y estudio socioeconómico familiar ---
    const grupo = unEspacio(texto(body.grupo));
    const cuatrimestreCursa = opcion(
      OPCIONES_BECA.cuatrimestreCursa,
      body.cuatrimestreCursa,
    );
    const carrera = unEspacio(texto(body.carrera));
    const personasDependen = opcion(
      OPCIONES_BECA.personasDependen,
      body.personasDependen,
    );
    const horasTrabajoSustento = opcion(
      OPCIONES_BECA.horasTrabajoSustento,
      body.horasTrabajoSustento,
    );
    const tipoTrabajoSustento = opcion(
      OPCIONES_BECA.tipoTrabajoSustento,
      body.tipoTrabajoSustento,
    );
    const ingresoSustento = opcion(
      OPCIONES_BECA.ingresoSustento,
      body.ingresoSustento,
    );
    const quienSustenta = unEspacio(texto(body.quienSustenta));
    const ocupacionSustento = unEspacio(texto(body.ocupacionSustento));
    const vivienda = opcionOtro(OPCIONES_BECA.vivienda, body.vivienda);
    const personasCasa = opcion(OPCIONES_BECA.personasCasa, body.personasCasa);
    const habitaciones = opcionOtro(
      OPCIONES_BECA.habitaciones,
      body.habitaciones,
    );
    const ubicacionVivienda = opcion(
      OPCIONES_BECA.ubicacionVivienda,
      body.ubicacionVivienda,
    );
    const bienes = variasOpciones(OPCIONES_BECA.bienes, body.bienes);
    const nivelColonia = opcion(OPCIONES_BECA.nivelColonia, body.nivelColonia);
    const transporte = variasOpciones(OPCIONES_BECA.transporte, body.transporte);

    const errores: string[] = [];
    if (!RE_NOMBRE.test(nombreCompleto))
      errores.push("Escribe tu nombre completo, iniciando por el nombre.");
    if (!RE_MATRICULA.test(matricula))
      errores.push("La matrícula debe tener de 5 a 20 letras o números.");
    if (domicilio.length < 10 || domicilio.length > 250)
      errores.push("Escribe tu domicilio: calle, número y colonia.");
    if (!telefono)
      errores.push("Escribe un número de celular de 10 dígitos.");
    if (!Number.isInteger(edad) || edad < 15 || edad > 99)
      errores.push("Escribe una edad válida.");
    if (!estadoCivil) errores.push("Selecciona tu estado civil.");
    if (!genero) errores.push("Selecciona tu género.");
    if (trabaja === null) errores.push("Indica si trabajas actualmente.");
    if (!Number.isFinite(ingresoMensual) || ingresoMensual < 0 || ingresoMensual > 1_000_000)
      errores.push("Escribe tu ingreso mensual en pesos (0 si no tienes).");
    if (actividadExtraclase === null)
      errores.push("Indica si realizas alguna actividad después de clases.");
    if (!viveCon) errores.push("Indica con quién vives actualmente.");
    if (!sustentoPrincipal)
      errores.push("Indica cuál es tu principal sustento económico.");
    if (!RE_GRUPO.test(grupo)) errores.push("Escribe tu grupo.");
    if (!cuatrimestreCursa)
      errores.push("Selecciona el cuatrimestre que cursas.");
    if (carrera.length < 3 || carrera.length > 120)
      errores.push("Escribe el nombre de la carrera que estudias.");
    if (!personasDependen)
      errores.push("Indica cuántas personas dependen del ingreso familiar principal.");
    if (!horasTrabajoSustento)
      errores.push("Indica cuántas horas a la semana trabaja quien sustenta a la familia.");
    if (!tipoTrabajoSustento)
      errores.push("Indica si el trabajo de quien sustenta a la familia es permanente, temporal o desempleado.");
    if (!ingresoSustento)
      errores.push("Indica a cuánto ascienden los ingresos mensuales de quien sustenta a la familia.");
    if (quienSustenta.length < 2 || quienSustenta.length > 100)
      errores.push("Escribe quién te sustenta económicamente.");
    if (ocupacionSustento.length < 2 || ocupacionSustento.length > 120)
      errores.push("Escribe la ocupación de la persona que te sustenta económicamente.");
    if (!vivienda)
      errores.push("Indica los datos de la vivienda en la que habitas (si eliges Otro, escribe cuál).");
    if (!personasCasa)
      errores.push("Indica cuántas personas habitan en la casa.");
    if (!habitaciones)
      errores.push("Indica con cuántas habitaciones cuenta la vivienda (si eliges Otro, escribe cuántas).");
    if (!ubicacionVivienda)
      errores.push("Indica si la vivienda está en zona urbana o rural.");
    if (!bienes) errores.push("Selecciona los bienes que disfrutas.");
    if (!nivelColonia)
      errores.push("Indica cómo consideras el nivel de tu colonia.");
    if (!transporte)
      errores.push("Selecciona el medio de transporte que usas para acudir a la UTEQ (si eliges Otro, escribe cuál).");
    if (correo && (!RE_CORREO.test(correo) || correo.length > 120))
      errores.push("El correo de contacto no es válido.");
    if (motivo.length < 10 || motivo.length > 1000)
      errores.push("Cuéntanos por qué solicitas la beca (de 10 a 1000 caracteres).");
    if (body.aceptaRequisitos !== true)
      errores.push(
        "Confirma que entregarás los documentos y la fotografía que pide la convocatoria.",
      );
    if (errores.length) {
      res.status(400).json({ message: "Error de validación", errors: errores });
      return;
    }

    try {
      const solicitud = await prisma.$transaction(async (tx) => {
        // Bloquea la fila del alumno: dos envíos simultáneos no pueden crear dos solicitudes.
        await tx.$queryRaw`SELECT id FROM auth."User" WHERE id = ${userId} FOR UPDATE`;
        const usuario = await tx.user.findUnique({
          where: { id: userId },
          select: { email: true, es_becado: true },
        });
        if (!usuario) throw new Error("Usuario no encontrado");
        if (usuario.es_becado)
          throw new SolicitudActiva(
            "Ya cuentas con la beca alimenticia activa.",
          );

        const activa = await tx.solicitudBeca.findFirst({
          where: { userId, estatus: "Pendiente" },
        });
        if (activa)
          throw new SolicitudActiva(
            "Ya tienes una solicitud de beca en proceso. Espera a que sea revisada.",
          );

        const creada = await tx.solicitudBeca.create({
          data: {
            userId,
            matricula,
            telefono: telefono!,
            correo: correo || usuario.email,
            motivo,
            cuatrimestre: cuatrimestreVigente(),
            nombreCompleto,
            domicilio,
            edad,
            estadoCivil,
            genero,
            trabaja,
            ingresoMensual,
            actividadExtraclase,
            viveCon,
            sustentoPrincipal,
            grupo,
            cuatrimestreCursa,
            carrera,
            personasDependen,
            horasTrabajoSustento,
            tipoTrabajoSustento,
            ingresoSustento,
            quienSustenta,
            ocupacionSustento,
            vivienda,
            personasCasa,
            habitaciones,
            ubicacionVivienda,
            bienes: bienes!,
            nivelColonia,
            transporte: transporte!,
          },
        });
        await tx.activityLog.create({
          data: {
            userId,
            accion: "SOLICITUD_BECA_CREADA",
            descripcion: `Envió una solicitud de beca alimenticia ${cuatrimestreVigente()} (matrícula ${matricula})`,
            ip_address: req.ip,
          },
        });
        return creada;
      });

      req.app
        .get("io")
        ?.to("admin")
        .emit("nueva_solicitud_beca", { id: solicitud.id });
      res
        .status(201)
        .json({
          message:
            "Solicitud registrada. Recuerda entregar tus documentos y fotografía para continuar con el proceso.",
          solicitud,
        });
    } catch (e: any) {
      if (e instanceof SolicitudActiva) {
        res.status(409).json({ message: e.message });
        return;
      }
      console.error("Error al crear solicitud de beca:", e);
      res.status(500).json({ message: "No se pudo registrar la solicitud." });
    }
  },

  /** GET /api/becas/solicitudes/mias - estado actual e historial del alumno. */
  mias: async (req: Request, res: Response): Promise<void> => {
    try {
      const [usuario, historial] = await Promise.all([
        prisma.user.findUnique({
          where: { id: req.user!.id },
          select: { es_becado: true },
        }),
        prisma.solicitudBeca.findMany({
          where: { userId: req.user!.id },
          orderBy: { created_at: "desc" },
        }),
      ]);
      res.json({
        convocatoria: { cuatrimestre: cuatrimestreVigente(), opciones: OPCIONES_BECA },
        esBecado: !!usuario?.es_becado,
        activa: historial.find((s) => s.estatus === "Pendiente") ?? null,
        historial,
      });
    } catch {
      res
        .status(500)
        .json({ message: "No se pudieron cargar tus solicitudes." });
    }
  },

  /** GET /api/becas/solicitudes?estatus=Pendiente|Aprobada|Rechazada (sin filtro: todas) */
  listar: async (req: Request, res: Response): Promise<void> => {
    try {
      const estatus = texto(req.query.estatus);
      const where = (ESTATUS_SOLICITUD as readonly string[]).includes(estatus)
        ? { estatus }
        : {};
      const solicitudes = await prisma.solicitudBeca.findMany({
        where,
        include: { user: usuarioSelect },
        orderBy: [{ estatus: "desc" }, { created_at: "asc" }],
      });
      const previas = await prisma.solicitudBeca.groupBy({
        by: ["userId"],
        where: {
          userId: { in: [...new Set(solicitudes.map((s) => s.userId))] },
        },
        _count: { _all: true },
      });
      const conteo = Object.fromEntries(
        previas.map((p) => [p.userId, p._count._all]),
      );
      res.json(
        solicitudes.map((s) => ({
          ...s,
          solicitudesDelAlumno: conteo[s.userId] ?? 1,
        })),
      );
    } catch {
      res
        .status(500)
        .json({ message: "No se pudieron cargar las solicitudes." });
    }
  },

  /** GET /api/becas/solicitudes/resumen */
  resumen: async (_req: Request, res: Response): Promise<void> => {
    const grupos = await prisma.solicitudBeca.groupBy({
      by: ["estatus"],
      _count: { _all: true },
    });
    const c = Object.fromEntries(grupos.map((g) => [g.estatus, g._count._all]));
    res.json({
      pendientes: c.Pendiente ?? 0,
      aprobadas: c.Aprobada ?? 0,
      rechazadas: c.Rechazada ?? 0,
    });
  },

  /** PATCH /api/becas/solicitudes/:id/documentos  body: { entregados: boolean } */
  documentos: async (req: Request, res: Response): Promise<void> => {
    const id = String(req.params.id);
    const entregados = siNo(req.body?.entregados);
    if (entregados === null) {
      res.status(400).json({ message: "Indica si los documentos fueron entregados." });
      return;
    }
    try {
      const actual = await prisma.solicitudBeca.findUnique({ where: { id } });
      if (!actual) {
        res.status(404).json({ message: "Solicitud no encontrada." });
        return;
      }
      if (actual.estatus !== "Pendiente") {
        res.status(409).json({
          message: `Esta solicitud ya fue revisada (${actual.estatus}).`,
        });
        return;
      }
      const solicitud = await prisma.solicitudBeca.update({
        where: { id },
        data: { documentosEntregados: entregados },
        include: { user: usuarioSelect },
      });
      await prisma.activityLog.create({
        data: {
          userId: req.user!.id,
          accion: entregados ? "BECA_DOCUMENTOS_RECIBIDOS" : "BECA_DOCUMENTOS_PENDIENTES",
          descripcion: `${entregados ? "Recibió" : "Desmarcó"} los documentos de beca de ${solicitud.user.nombre}`,
          ip_address: req.ip,
        },
      });
      res.json({ solicitud });
    } catch (e: any) {
      console.error("Error al marcar documentos de beca:", e);
      res.status(500).json({ message: "No se pudo actualizar la solicitud." });
    }
  },

  /** PATCH /api/becas/solicitudes/:id  body: { decision: "Aprobada" | "Rechazada", comentario? } */
  revisar: async (req: Request, res: Response): Promise<void> => {
    const id = String(req.params.id);
    const decision = texto(req.body?.decision);
    const comentario = texto(req.body?.comentario).slice(0, 500);

    if (decision !== "Aprobada" && decision !== "Rechazada") {
      res
        .status(400)
        .json({ message: "La decisión debe ser «Aprobada» o «Rechazada»." });
      return;
    }
    if (decision === "Rechazada" && comentario.length < 5) {
      res
        .status(400)
        .json({
          message: "Escribe el motivo del rechazo para informarlo al alumno.",
        });
      return;
    }

    try {
      const resultado = await prisma.$transaction(async (tx) => {
        const actual = await tx.solicitudBeca.findUnique({
          where: { id },
          include: { user: usuarioSelect },
        });
        if (!actual) return { estado: 404 as const };
        if (actual.estatus !== "Pendiente")
          return { estado: 409 as const, estatus: actual.estatus };
        if (decision === "Aprobada" && !actual.documentosEntregados)
          return { estado: 428 as const };

        if (decision === "Aprobada") {
          await tx.user.update({
            where: { id: actual.userId },
            data: { es_becado: true },
          });
        }
        const solicitud = await tx.solicitudBeca.update({
          where: { id },
          data: {
            estatus: decision,
            comentario: comentario || null,
            revisadoPor: req.user!.id,
            fecha_revision: new Date(),
          },
          include: { user: usuarioSelect },
        });
        await tx.activityLog.create({
          data: {
            userId: req.user!.id,
            accion:
              decision === "Aprobada"
                ? "SOLICITUD_BECA_APROBADA"
                : "SOLICITUD_BECA_RECHAZADA",
            descripcion: `${decision === "Aprobada" ? "Aprobó" : "Rechazó"} la solicitud de beca de ${actual.user.nombre} (${actual.user.email})${comentario ? `: ${comentario}` : ""}`,
            ip_address: req.ip,
          },
        });
        return { estado: 200 as const, solicitud };
      });

      if (resultado.estado === 404) {
        res.status(404).json({ message: "Solicitud no encontrada." });
        return;
      }
      if (resultado.estado === 428) {
        res.status(409).json({
          message:
            "Marca primero que el alumno entregó sus documentos y fotografía.",
        });
        return;
      }
      if (resultado.estado === 409) {
        res
          .status(409)
          .json({
            message: `Esta solicitud ya fue revisada (${resultado.estatus}).`,
          });
        return;
      }

      const s = resultado.solicitud;
      const aprobada = decision === "Aprobada";
      const mensaje = aprobada
        ? "Tu solicitud de beca alimenticia fue aprobada. Ya puedes reclamar tu menú del día."
        : `Tu solicitud de beca alimenticia fue rechazada: ${comentario}. Puedes volver a solicitarla.`;
      const io = req.app.get("io");
      notificarUsuario(io, s.userId, mensaje);
      io?.to(s.userId).emit("beca_actualizada", {
        estatus: decision,
        esBecado: aprobada,
      });
      sendEmail(
        s.correo,
        aprobada
          ? "Tu beca alimenticia fue aprobada - TuCampus"
          : "Resultado de tu solicitud de beca - TuCampus",
        `<div style="font-family:Arial,sans-serif;font-size:15px;color:#111827">
           <p>Hola, ${html(s.user.nombre)}.</p><p>${html(mensaje)}</p><p>Equipo TuCampus</p></div>`,
      ).catch((e) =>
        console.error("No se pudo enviar el correo de la beca:", e.message),
      );

      res.json({
        message: aprobada ? "Solicitud aprobada" : "Solicitud rechazada",
        solicitud: s,
      });
    } catch (e: any) {
      console.error("Error al revisar solicitud de beca:", e);
      res.status(500).json({ message: "No se pudo guardar la revisión." });
    }
  },
};
