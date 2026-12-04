import { sessionMock, tokenDePrueba } from "./sesionMock";
import request from "supertest";

const fn = () => jest.fn();
const mockPrisma: any = {
  session: sessionMock(),
  $queryRaw: jest.fn(async () => []),
  $transaction: jest.fn(async (arg: any) =>
    typeof arg === "function" ? arg(mockPrisma) : Promise.all(arg),
  ),
  user: { findUnique: fn(), update: fn() },
  order: {
    findFirst: fn(),
    findUnique: fn(),
    updateMany: fn(),
    count: fn(),
    findMany: fn(),
  },
  notificacion: { create: fn(), findFirst: fn() },
  activityLog: { create: fn() },
  imageFile: { findUnique: fn(), create: fn(), count: fn() },
  solicitudBeca: {
    findFirst: fn(),
    findMany: fn(),
    findUnique: fn(),
    create: fn(),
    update: fn(),
    groupBy: fn(),
  },
};

jest.mock("../lib/prismaClient", () => ({
  __esModule: true,
  default: mockPrisma,
}));
jest.mock("../lib/emailService", () => ({
  __esModule: true,
  sendEmail: jest.fn(async () => undefined),
}));

import app from "../../app";
import {
  ImagenError,
  detectarFormato,
  normalizarImagen,
} from "../services/imageStorage";

const token = tokenDePrueba;

const ALUMNO = token("alumno-1", "Al", "Ana Alumna");
const COCINA = token("cocina-1", "A_C", "Carla Cocina");
const ADMIN = token("admin-1", "A", "Adrian Admin");

beforeEach(() => {
  jest.clearAllMocks();
  mockPrisma.notificacion.findFirst.mockResolvedValue(null);
  mockPrisma.notificacion.create.mockResolvedValue({ id: "n1" });
  mockPrisma.activityLog.create.mockResolvedValue({});
  mockPrisma.order.count.mockResolvedValue(0);
  mockPrisma.order.findMany.mockResolvedValue([]);
});

describe("RQF24 - solicitud de beca alimenticia", () => {
  // Formulario oficial UTEQ "Solicitud de Beca Alimenticia".
  const valida = {
    nombreCompleto: "Ana  María López Pérez",
    matricula: "2024171010",
    domicilio: "Av. Pie de la Cuesta 2501, Col. Unidad Nacional",
    telefono: "+52 442 123 4567",
    edad: "19",
    estadoCivil: "Soltero(a)",
    genero: "Mujer",
    trabaja: "No",
    ingresoMensual: "$1,500",
    actividadExtraclase: "Si",
    viveCon: "Madre/Hnos",
    sustentoPrincipal: "Madre",
    grupo: "A",
    cuatrimestreCursa: "5",
    carrera: "Ingeniería en Desarrollo de Software",
    personasDependen: "3-5",
    horasTrabajoSustento: "De 31 a 40",
    tipoTrabajoSustento: "Permanente",
    ingresoSustento: "De $8,001 a $12,000",
    quienSustenta: "Mi mamá",
    ocupacionSustento: "Comerciante",
    vivienda: "Es rentada",
    personasCasa: "4",
    habitaciones: "3",
    ubicacionVivienda: "Zona urbana",
    bienes: ["Computadora", "Teléfono celular en plan"],
    nivelColonia: "Medio bajo",
    transporte: ["Transporte público"],
    correo: "",
    motivo: "Mi familia depende de un solo ingreso.",
    aceptaRequisitos: true,
  };

  it("valida los campos del formulario", async () => {
    const res = await request(app)
      .post("/api/becas/solicitudes")
      .set("Authorization", ALUMNO)
      .send({ matricula: "1", telefono: "x" });
    expect(res.status).toBe(400);
    // nombre, matrícula, domicilio, celular, edad, estado civil, género,
    // trabaja, ingreso, actividad, vive con, sustento, aceptación, los 3 datos
    // académicos, los 13 del estudio socioeconómico y el motivo de la solicitud.
    expect(res.body.errors).toHaveLength(30);
    expect(mockPrisma.solicitudBeca.create).not.toHaveBeenCalled();
  });

  it("rechaza opciones que no están en el formulario oficial", async () => {
    const res = await request(app)
      .post("/api/becas/solicitudes")
      .set("Authorization", ALUMNO)
      .send({ ...valida, estadoCivil: "Divorciado", viveCon: "Amigos" });
    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([
      "Selecciona tu estado civil.",
      "Indica con quién vives actualmente.",
    ]);
  });

  it("registra la solicitud y avisa al administrador", async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      email: "alumno-1@test.mx",
      es_becado: false,
    });
    mockPrisma.solicitudBeca.findFirst.mockResolvedValue(null);
    mockPrisma.solicitudBeca.create.mockImplementation(
      async ({ data }: any) => ({ id: "s1", estatus: "Pendiente", ...data }),
    );
    const res = await request(app)
      .post("/api/becas/solicitudes")
      .set("Authorization", ALUMNO)
      .send(valida);
    expect(res.status).toBe(201);
    expect(res.body.solicitud.correo).toBe("alumno-1@test.mx");
    expect(mockPrisma.$queryRaw).toHaveBeenCalled();
    // Los datos se guardan normalizados.
    expect(mockPrisma.solicitudBeca.create.mock.calls[0][0].data).toMatchObject({
      nombreCompleto: "Ana María López Pérez",
      telefono: "4421234567",
      edad: 19,
      trabaja: false,
      ingresoMensual: 1500,
      actividadExtraclase: true,
      viveCon: "Madre/Hnos",
      sustentoPrincipal: "Madre",
      cuatrimestre: "Enero-Abril 2027",
      grupo: "A",
      cuatrimestreCursa: "5",
      carrera: "Ingeniería en Desarrollo de Software",
      personasDependen: "3-5",
      vivienda: "Es rentada",
      habitaciones: "3",
      bienes: ["Computadora", "Teléfono celular en plan"],
      nivelColonia: "Medio bajo",
      transporte: ["Transporte público"],
    });
  });

  it("acepta 'Otro: texto' en vivienda, habitaciones y transporte", async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      email: "alumno-1@test.mx",
      es_becado: false,
    });
    mockPrisma.solicitudBeca.findFirst.mockResolvedValue(null);
    mockPrisma.solicitudBeca.create.mockImplementation(
      async ({ data }: any) => ({ id: "s1", estatus: "Pendiente", ...data }),
    );
    const res = await request(app)
      .post("/api/becas/solicitudes")
      .set("Authorization", ALUMNO)
      .send({
        ...valida,
        vivienda: "Otro: Casa de un tío",
        habitaciones: "Otro: 6",
        transporte: ["Bicicleta", "Otro: Patineta"],
      });
    expect(res.status).toBe(201);
    expect(mockPrisma.solicitudBeca.create.mock.calls[0][0].data).toMatchObject({
      vivienda: "Otro: Casa de un tío",
      habitaciones: "Otro: 6",
      transporte: ["Bicicleta", "Otro: Patineta"],
    });
  });

  it("rechaza 'Otro' sin texto y casillas vacías o desconocidas", async () => {
    const res = await request(app)
      .post("/api/becas/solicitudes")
      .set("Authorization", ALUMNO)
      .send({ ...valida, vivienda: "Otro", bienes: [], transporte: ["Cohete"] });
    expect(res.status).toBe(400);
    expect(res.body.errors).toHaveLength(3);
    expect(mockPrisma.solicitudBeca.create).not.toHaveBeenCalled();
  });

  it("no permite una segunda solicitud mientras haya una pendiente", async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      email: "alumno-1@test.mx",
      es_becado: false,
    });
    mockPrisma.solicitudBeca.findFirst.mockResolvedValue({
      id: "s1",
      estatus: "Pendiente",
    });
    const res = await request(app)
      .post("/api/becas/solicitudes")
      .set("Authorization", ALUMNO)
      .send(valida);
    expect(res.status).toBe(409);
    expect(mockPrisma.solicitudBeca.create).not.toHaveBeenCalled();
  });

  it("cocina no puede enviar ni revisar solicitudes", async () => {
    expect(
      (
        await request(app)
          .post("/api/becas/solicitudes")
          .set("Authorization", COCINA)
          .send(valida)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .patch("/api/becas/solicitudes/s1")
          .set("Authorization", COCINA)
          .send({ decision: "Aprobada" })
      ).status,
    ).toBe(403);
  });

  it("el rechazo exige un motivo", async () => {
    const res = await request(app)
      .patch("/api/becas/solicitudes/s1")
      .set("Authorization", ADMIN)
      .send({ decision: "Rechazada", comentario: "" });
    expect(res.status).toBe(400);
  });

  it("al aprobar se activa es_becado y se notifica al alumno", async () => {
    const usuario = {
      id: "alumno-1",
      nombre: "Ana",
      email: "alumno-1@test.mx",
      matricula: "2024171010",
      es_becado: false,
    };
    mockPrisma.solicitudBeca.findUnique.mockResolvedValue({
      id: "s1",
      userId: "alumno-1",
      estatus: "Pendiente",
      documentosEntregados: true,
      user: usuario,
    });
    mockPrisma.solicitudBeca.update.mockImplementation(
      async ({ data }: any) => ({
        id: "s1",
        userId: "alumno-1",
        correo: "alumno-1@test.mx",
        ...data,
        user: { ...usuario, es_becado: true },
      }),
    );
    const res = await request(app)
      .patch("/api/becas/solicitudes/s1")
      .set("Authorization", ADMIN)
      .send({ decision: "Aprobada" });
    expect(res.status).toBe(200);
    expect(mockPrisma.user.update).toHaveBeenCalledWith({
      where: { id: "alumno-1" },
      data: { es_becado: true },
    });
    expect(res.body.solicitud.user.es_becado).toBe(true);
    expect(mockPrisma.notificacion.create).toHaveBeenCalled();
  });

  it("no se aprueba sin documentos entregados", async () => {
    mockPrisma.solicitudBeca.findUnique.mockResolvedValue({
      id: "s1",
      userId: "alumno-1",
      estatus: "Pendiente",
      documentosEntregados: false,
      user: { nombre: "Ana" },
    });
    const res = await request(app)
      .patch("/api/becas/solicitudes/s1")
      .set("Authorization", ADMIN)
      .send({ decision: "Aprobada" });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/documentos/);
    expect(mockPrisma.user.update).not.toHaveBeenCalled();
  });

  it("el administrador marca los documentos como entregados", async () => {
    mockPrisma.solicitudBeca.findUnique.mockResolvedValue({
      id: "s1",
      estatus: "Pendiente",
    });
    mockPrisma.solicitudBeca.update.mockImplementation(async ({ data }: any) => ({
      id: "s1",
      ...data,
      user: { nombre: "Ana" },
    }));
    const res = await request(app)
      .patch("/api/becas/solicitudes/s1/documentos")
      .set("Authorization", ADMIN)
      .send({ entregados: true });
    expect(res.status).toBe(200);
    expect(res.body.solicitud.documentosEntregados).toBe(true);

    const alumno = await request(app)
      .patch("/api/becas/solicitudes/s1/documentos")
      .set("Authorization", ALUMNO)
      .send({ entregados: true });
    expect(alumno.status).toBe(403);
  });

  it("una solicitud ya revisada no se puede volver a decidir", async () => {
    mockPrisma.solicitudBeca.findUnique.mockResolvedValue({
      id: "s1",
      userId: "alumno-1",
      estatus: "Aprobada",
      user: {},
    });
    const res = await request(app)
      .patch("/api/becas/solicitudes/s1")
      .set("Authorization", ADMIN)
      .send({ decision: "Rechazada", comentario: "Datos incompletos" });
    expect(res.status).toBe(409);
    expect(mockPrisma.user.update).not.toHaveBeenCalled();
  });
});
