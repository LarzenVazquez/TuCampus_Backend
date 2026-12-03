import http from "http";
import { Server, Socket } from "socket.io";
import cron from "node-cron";
import dotenv from "dotenv";
import app from "./app";
import { train } from "./src/api/controllers/iaController";
import { evaluarSaturacionKDS } from "./src/services/kdsSaturationService";
import { corsOriginCallback } from "./src/lib/appConfig";
import { verificarSesion, limpiarSesionesVencidas } from "./src/lib/sesiones";
import { liberarReservasVencidas } from "./src/services/pagoService";

dotenv.config();

const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: corsOriginCallback,
    methods: ["GET", "POST"],
    credentials: true,
  },
});

app.set("io", io);

/**
 * Cada socket se autentica con el token de sesión del handshake. Solo un
 * socket autenticado entra a la sala de su propio usuario (notificaciones,
 * chats, estado de pedidos) y, según su rol, a "staff" o "admin". Un socket
 * sin sesión válida queda conectado pero sin salas: solo recibe los avisos
 * públicos (saturación del KDS).
 */
io.use(async (socket, next) => {
  try {
    const raw =
      (socket.handshake.auth as any)?.token ||
      (socket.handshake.headers.authorization || "").toString().split(" ")[1];
    socket.data.user = await verificarSesion(raw);
  } catch (err: any) {
    console.error("Socket auth:", err.message);
    socket.data.user = null;
  }
  next();
});

io.on("connection", (socket: Socket) => {
  const autenticado = socket.data.user as { id: string; rol: string } | null;
  if (!autenticado) return;

  socket.join(autenticado.id);
  if (autenticado.rol === "A_C" || autenticado.rol === "A") socket.join("staff");
  if (autenticado.rol === "A") socket.join("admin");

  // Flujo heredado de los frontends: solo puede unirse a su propia sala.
  socket.on("join_user_room", (userId: unknown) => {
    if (userId === autenticado.id) socket.join(autenticado.id);
  });
});

const tareaEntrenarIA = async () => {
  await train(
    {} as any,
    { status: () => ({ json: () => {} }), json: () => {} } as any,
  );
};

async function initialize(): Promise<void> {
  const PORT = process.env.PORT || 3000;

  server.listen(Number(PORT), "0.0.0.0", () => {
    console.log(`Server corriendo en puerto ${PORT}`);
    console.log("WebSockets: Activo");
  });

  cron.schedule("0 * * * *", async () => {
    console.log("IA: Iniciando entrenamiento programado");
    try {
      await tareaEntrenarIA();
    } catch (err: any) {
      console.error("IA Cron Error:", err.message);
    }
  });

  cron.schedule("* * * * *", async () => {
    try {
      await evaluarSaturacionKDS(io);
    } catch (err: any) {
      console.error("KDS Saturación Cron Error:", err.message);
    }
    try {
      const liberados = await liberarReservasVencidas();
      if (liberados > 0)
        console.log(`Pagos: ${liberados} reserva(s) de stock vencida(s) liberada(s)`);
    } catch (err: any) {
      console.error("Reservas Cron Error:", err.message);
    }
  });

  cron.schedule("17 * * * *", async () => {
    try {
      await limpiarSesionesVencidas();
    } catch (err: any) {
      console.error("Sesiones Cron Error:", err.message);
    }
  });

  try {
    console.log("IA: Ejecutando entrenamiento inicial...");
    await tareaEntrenarIA();
  } catch (err: any) {
    console.error("IA: entrenamiento inicial falló:", err.message);
  }

  try {
    await evaluarSaturacionKDS(io);
    console.log("KDS: Monitor de saturación activo");
  } catch (err: any) {
    console.error("KDS: cálculo inicial falló:", err.message);
  }
}

initialize();
