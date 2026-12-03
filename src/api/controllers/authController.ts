import { Request, Response } from "express";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import forge from "node-forge";
import crypto from "crypto";
import axios from "axios";
import FormData from "form-data";
const otplib = require("otplib");
const authenticator = otplib.authenticator;
import prisma from "../../lib/prismaClient";
import { decryptrsa, getpublickey } from "../../utils/cryptoHelper";
import { sendEmail } from "../../lib/emailService";
import { resolveFrontendBase, frontendPaths } from "../../lib/appConfig";
import { sanitizeUser } from "../../lib/sanitize";
import {
  crearSesion,
  firmarProposito,
  huellaPassword,
  leerProposito,
  revocarSesiones,
} from "../../lib/sesiones";

/**
 * Dominios de correo permitidos para registrarse (ALLOWED_EMAIL_DOMAINS,
 * separados por coma, p. ej. "uteq.edu.mx"). Vacío = cualquier dominio.
 */
const dominiosPermitidos = () =>
  (process.env.ALLOWED_EMAIL_DOMAINS || "")
    .split(",")
    .map((d) => d.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);

class DescifradoError extends Error {}

/** Descifra un valor enviado con el esquema RSA + AES-CBC del frontend. */
const descifrador = (encryptedAesKey: unknown, iv: unknown) => {
  if (typeof encryptedAesKey !== "string" || typeof iv !== "string")
    throw new DescifradoError("Datos cifrados incompletos");
  let aesKey: string;
  let ivBytes: string;
  try {
    aesKey = forge.util.hexToBytes(decryptrsa(encryptedAesKey));
    ivBytes = forge.util.hexToBytes(iv);
  } catch {
    throw new DescifradoError("No se pudo descifrar la llave");
  }
  return (enc: unknown): string => {
    if (typeof enc !== "string") throw new DescifradoError("Dato cifrado inválido");
    const d = forge.cipher.createDecipher("AES-CBC", aesKey);
    d.start({ iv: ivBytes });
    d.update(forge.util.createBuffer(forge.util.decode64(enc)));
    if (!d.finish()) throw new DescifradoError("Dato cifrado inválido");
    return d.output.toString();
  };
};

const usuarioDeSesion = (user: any) => ({
  id: user.id,
  nombre: user.nombre,
  rol: user.rol,
  email: user.email,
  matricula: user.matricula ?? null,
  fotoUrl: user.userFiles?.[0]?.url_archivo || null,
  vendedor_verificado: user.vendedor_verificado,
  email_verificado: user.email_verificado,
  es_becado: user.es_becado,
  activo: user.activo,
  two_factor_enabled: user.two_factor_enabled,
  created_at: user.created_at,
});

interface AuthenticatedRequest extends Request {
  user?: { id: string; rol: string; email: string; nombre: string; sid?: string };
}

export const getPublicKeyEndpoint = (_req: Request, res: Response) => {
  res.json({ publicKey: getpublickey() });
};

export const register = async (req: Request, res: Response) => {
  try {
    const { nombre, email, password, matricula } = req.body;
    const dominios = dominiosPermitidos();
    const dominio = String(email).split("@")[1]?.toLowerCase();
    if (dominios.length > 0 && !dominios.includes(dominio)) {
      return res.status(400).json({
        message: `Regístrate con tu correo institucional (@${dominios[0]}).`,
      });
    }
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing)
      return res.status(400).json({ message: "Email ya registrado" });

    const hashedPassword = await bcrypt.hash(password, 10);
    const newUser = await prisma.user.create({
      data: { nombre, email, password: hashedPassword, matricula, rol: "Al" },
    });

    const verifyToken = firmarProposito({ email }, "verify", "24h");
    const verifyLink = `${resolveFrontendBase(req)}${frontendPaths.verifyEmail}?token=${encodeURIComponent(verifyToken)}`;

    await sendEmail(
      email,
      "Verifica tu correo - TuCampus",
      `
      <div style="font-family: 'Segoe UI', Arial, sans-serif; background-color: #f4f4f7; padding: 32px 16px;">
        <div style="max-width: 480px; margin: 0 auto; background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,0.1);">
          <div style="background-color: #4f46e5; padding: 28px 32px; text-align: center;">
            <h1 style="margin: 0; color: #ffffff; font-size: 22px; font-weight: 700;">TuCampus</h1>
          </div>
          <div style="padding: 32px;">
            <h2 style="margin: 0 0 12px; color: #111827; font-size: 20px;">¡Bienvenido, ${nombre}!</h2>
            <p style="margin: 0 0 20px; color: #4b5563; font-size: 15px; line-height: 1.5;">
              Gracias por registrarte con tu correo institucional. Para activar tu cuenta y empezar a usar TuCampus, confirma tu correo dando clic en el siguiente botón:
            </p>
            <div style="text-align: center; margin: 28px 0;">
              <a href="${verifyLink}" style="background-color: #4f46e5; color: #ffffff; text-decoration: none; font-weight: 600; font-size: 15px; padding: 14px 32px; border-radius: 8px; display: inline-block;">
                Verificar mi cuenta
              </a>
            </div>
            <p style="margin: 0 0 8px; color: #6b7280; font-size: 13px; line-height: 1.5;">
              Este enlace es válido por <strong>24 horas</strong>. Si no verificas tu cuenta en ese tiempo, tendrás que registrarte de nuevo.
            </p>
            <p style="margin: 20px 0 0; color: #9ca3af; font-size: 12px; line-height: 1.5;">
              Si el botón no funciona, copia y pega este enlace en tu navegador:<br>
              <span style="word-break: break-all; color: #6b7280;">${verifyLink}</span>
            </p>
          </div>
          <div style="background-color: #f9fafb; padding: 16px 32px; text-align: center;">
            <p style="margin: 0; color: #9ca3af; font-size: 12px;">
              Si tú no creaste esta cuenta, puedes ignorar este correo.
            </p>
          </div>
        </div>
      </div>
      `,
    );

    res.status(201).json({
      status: "success",
      message: "Usuario registrado.",
      userId: newUser.id,
    });
  } catch (error: any) {
    console.error(" ERROR REGISTRO:", error);
    res
      .status(500)
      .json({ message: "Error al registrar" });
  }
};

export const verifyEmail = async (req: Request, res: Response) => {
  try {
    const { token } = req.query as { token: string };
    if (!token)
      return res.status(400).json({ error: "Falta el token de verificación." });
    const decoded = jwt.verify(token, process.env.JWT_SECRET as string) as {
      email?: string;
      purpose?: string;
    };
    // Enlaces nuevos llevan purpose "verify"; los enviados antes de esta
    // versión no traen purpose (se aceptan mientras no caduquen).
    if (!decoded?.email || (decoded.purpose && decoded.purpose !== "verify"))
      throw new Error("Token sin correo");
    await prisma.user.update({
      where: { email: decoded.email },
      data: { email_verificado: true },
    });
    res.json({ message: "¡Correo verificado!" });
  } catch (error: any) {
    console.error(" ERROR VERIFY EMAIL:", error);
    res.status(400).json({ error: "El enlace expiró o es inválido." });
  }
};

export const login = async (req: Request, res: Response) => {
  try {
    const { email, encryptedPassword, encryptedAesKey, iv, captchaToken } =
      req.body;
    if (!captchaToken)
      return res.status(400).json({ message: "Captcha requerido." });
    if (!process.env.RECAPTCHA_SECRET_KEY) {
      console.error("RECAPTCHA_SECRET_KEY no está configurada");
      return res
        .status(503)
        .json({ message: "El inicio de sesión no está disponible por ahora." });
    }

    const captchaRes = await axios.post(
      `https://www.google.com/recaptcha/api/siteverify`,
      null,
      {
        params: {
          secret: process.env.RECAPTCHA_SECRET_KEY,
          response: captchaToken,
        },
      },
    );

    if (!captchaRes.data?.success)
      return res.status(401).json({ message: "Captcha fallido" });

    let passwordPlana: string;
    try {
      passwordPlana = descifrador(encryptedAesKey, iv)(encryptedPassword);
    } catch {
      // La llave RSA cambia al reiniciar el servidor: el frontend debe pedirla de nuevo.
      return res.status(400).json({
        message: "No se pudo leer la contraseña. Recarga la página e intenta de nuevo.",
      });
    }
    const user = await prisma.user.findUnique({
      where: { email },
      include: { userFiles: { orderBy: { createdAt: "desc" }, take: 1 } },
    });

    if (!user || !(await bcrypt.compare(passwordPlana, user.password))) {
      return res.status(401).json({ message: "Credenciales incorrectas" });
    }

    if (user.activo === false) {
      return res.status(403).json({
        message: "Tu cuenta ha sido desactivada. Contacta a administración.",
      });
    }

    if (!user.email_verificado)
      return res.status(403).json({ message: "Verifica tu correo" });

    if (user.two_factor_enabled && user.two_factor_secret) {
      // El segundo paso solo se puede hacer con este token, que demuestra que
      // la contraseña ya se validó. Caduca en 5 minutos.
      return res.json({
        status: "2FA_REQUIRED",
        message: "Se requiere segundo factor de autenticación.",
        tempToken: firmarProposito(
          { id: user.id, ph: huellaPassword(user.password) },
          "2fa",
          "5m",
        ),
      });
    }

    res.json({
      status: "success",
      token: await crearSesion(user),
      user: usuarioDeSesion(user),
    });
  } catch (error: any) {
    console.error(" ERROR LOGIN:", error);
    res
      .status(500)
      .json({ message: "Error al iniciar sesión" });
  }
};

export const setup2FA = async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  try {
    if (!authReq.user)
      return res.status(401).json({ message: "No autorizado" });

    const actual = await prisma.user.findUnique({
      where: { id: authReq.user.id },
      select: { two_factor_enabled: true },
    });
    if (actual?.two_factor_enabled) {
      return res
        .status(409)
        .json({ message: "Ya tienes la verificación en dos pasos activa." });
    }

    const secret = authenticator.generateSecret();

    const otpauthUrl = authenticator.keyuri(
      authReq.user.email,
      "TuCampus",
      secret,
    );

    await prisma.user.update({
      where: { id: authReq.user.id },
      data: { two_factor_secret: secret },
    });

    res.json({
      secret,
      otpauthUrl,
    });
  } catch (error: any) {
    console.error(" ERROR SETUP 2FA:", error);
    res
      .status(500)
      .json({ message: "Error al configurar 2FA" });
  }
};

/** POST /auth/verify-2fa  body: { tempToken, code } — segundo paso del login. */
export const verify2FA = async (req: Request, res: Response) => {
  try {
    const { tempToken, code } = req.body;
    const pendiente = leerProposito<{ id: string; ph: string }>(tempToken, "2fa");
    if (!pendiente?.id) {
      return res.status(401).json({
        message: "Tu verificación expiró. Inicia sesión de nuevo.",
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: pendiente.id },
      include: { userFiles: { orderBy: { createdAt: "desc" }, take: 1 } },
    });

    if (
      !user ||
      !user.two_factor_enabled ||
      !user.two_factor_secret ||
      huellaPassword(user.password) !== pendiente.ph
    ) {
      return res.status(401).json({
        message: "Tu verificación expiró. Inicia sesión de nuevo.",
      });
    }

    if (user.activo === false) {
      return res.status(403).json({
        message: "Tu cuenta ha sido desactivada. Contacta a administración.",
      });
    }

    if (!authenticator.check(String(code), user.two_factor_secret)) {
      return res
        .status(401)
        .json({ message: "Código dinámico incorrecto o expirado." });
    }

    res.json({
      status: "success",
      token: await crearSesion(user),
      user: usuarioDeSesion(user),
    });
  } catch (error: any) {
    console.error(" ERROR VERIFY 2FA:", error);
    res.status(500).json({ message: "Error interno al validar factor" });
  }
};

/**
 * POST /auth/enable-2fa  body: { code } — confirma la configuración hecha con
 * /auth/setup-2fa (requiere sesión). Activa el 2FA si el código es correcto.
 */
export const enable2FA = async (req: Request, res: Response) => {
  try {
    const code = String(req.body?.code ?? "").trim();
    if (!/^\d{6}$/.test(code)) {
      return res
        .status(400)
        .json({ message: "El código debe tener exactamente 6 dígitos." });
    }
    const user = await prisma.user.findUnique({
      where: { id: req.user!.id },
      include: { userFiles: { orderBy: { createdAt: "desc" }, take: 1 } },
    });
    if (!user || !user.two_factor_secret) {
      return res
        .status(400)
        .json({ message: "Primero inicia la configuración del 2FA." });
    }
    if (!authenticator.check(code, user.two_factor_secret)) {
      return res
        .status(401)
        .json({ message: "Código dinámico incorrecto o expirado." });
    }
    if (!user.two_factor_enabled) {
      await prisma.user.update({
        where: { id: user.id },
        data: { two_factor_enabled: true },
      });
    }
    res.json({
      status: "success",
      message: "Verificación en dos pasos activada.",
      user: usuarioDeSesion({ ...user, two_factor_enabled: true }),
    });
  } catch (error: any) {
    console.error(" ERROR ENABLE 2FA:", error);
    res.status(500).json({ message: "Error al activar el 2FA" });
  }
};

export const uploadSecureFile = async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  try {
    if (!authReq.file || !authReq.user)
      return res.status(400).json({ message: "Archivo o usuario no válido" });

    const fileBuffer = authReq.file.buffer;
    const fileHash = crypto
      .createHash("sha256")
      .update(fileBuffer)
      .digest("hex");

    const form = new FormData();
    form.append("image", fileBuffer.toString("base64"));
    const imgbbRes = await axios.post(
      `https://api.imgbb.com/1/upload?key=${process.env.IMGBB_API_KEY}`,
      form,
      { headers: form.getHeaders() },
    );

    await prisma.userFile.create({
      data: {
        userId: authReq.user.id,
        nombre_archivo: authReq.file.originalname,
        url_archivo: imgbbRes.data.data.url,
        file_hash: fileHash,
        tipo_archivo: "perfil",
      },
    });

    res.json({
      status: "success",
      url: imgbbRes.data.data.url,
      fotoUrl: imgbbRes.data.data.url,
    });
  } catch (error: any) {
    console.error(" ERROR UPLOAD:", error.message);
    res.status(500).json({ message: "Error al subir la imagen" });
  }
};

export const getProfile = async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  if (!authReq.user) return res.status(401).json({ message: "No autorizado" });

  try {
    const user = await prisma.user.findUnique({
      where: { id: authReq.user.id },
      include: { userFiles: { orderBy: { createdAt: "desc" }, take: 1 } },
    });
    if (!user)
      return res.status(404).json({ message: "Usuario no encontrado" });

    const { userFiles, ...resto } = user;
    res.json({
      ...sanitizeUser(resto),
      fotoUrl: userFiles[0]?.url_archivo || null,
    });
  } catch (error: any) {
    console.error(" ERROR PROFILE:", error);
    res.status(500).json({ message: "Error al obtener el perfil" });
  }
};

export const logout = async (req: Request, res: Response) => {
  try {
    if (req.user?.sid)
      await prisma.session.deleteMany({ where: { id: req.user.sid } });
  } catch (error: any) {
    console.error(" ERROR LOGOUT:", error.message);
  }
  res.json({ message: "Sesión cerrada" });
};

export const changePassword = async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  try {
    const {
      encryptedCurrentPassword,
      encryptedNewPassword,
      encryptedAesKey,
      iv,
    } = authReq.body;
    let decrypt: (enc: unknown) => string;
    try {
      decrypt = descifrador(encryptedAesKey, iv);
    } catch {
      return res.status(400).json({
        message: "No se pudieron leer las contraseñas. Recarga la página e intenta de nuevo.",
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: authReq.user?.id },
    });
    if (
      !user ||
      !(await bcrypt.compare(decrypt(encryptedCurrentPassword), user.password))
    )
      return res.status(400).json({ message: "Contraseña actual incorrecta" });

    const nuevaPlana = decrypt(encryptedNewPassword);
    if (!nuevaPlana || nuevaPlana.length < 8)
      return res.status(400).json({
        message: "La nueva contraseña debe tener al menos 8 caracteres.",
      });

    const hashedNewPassword = await bcrypt.hash(nuevaPlana, 10);
    await prisma.user.update({
      where: { id: user.id },
      data: { password: hashedNewPassword },
    });
    // Cierra las demás sesiones abiertas (otros dispositivos).
    await revocarSesiones(user.id, authReq.user?.sid);
    res.json({ message: "Contraseña actualizada" });
  } catch (error: any) {
    if (error instanceof DescifradoError)
      return res.status(400).json({ message: "Contraseña actual incorrecta" });
    console.error(" ERROR CHANGE PASSWORD:", error);
    res.status(500).json({ message: "Error interno" });
  }
};

export const forgotPassword = async (req: Request, res: Response) => {
  try {
    const { email } = req.body;
    const user = await prisma.user.findUnique({ where: { email } });
    if (user) {
      // "ph" amarra el enlace a la contraseña actual: deja de servir en
      // cuanto se usa (o si la contraseña cambia por otra vía).
      const resetToken = firmarProposito(
        { id: user.id, ph: huellaPassword(user.password) },
        "reset",
        "1h",
      );
      const resetLink = `${resolveFrontendBase(req)}${frontendPaths.resetPassword}?token=${encodeURIComponent(resetToken)}`;
      await sendEmail(
        email,
        "Recupera tu contraseña - TuCampus",
        `
      <div style="font-family: 'Segoe UI', Arial, sans-serif; background-color: #f4f4f7; padding: 32px 16px;">
        <div style="max-width: 480px; margin: 0 auto; background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 1px 3px rgba(0,0,0,0.1);">
          <div style="background-color: #4f46e5; padding: 28px 32px; text-align: center;">
            <h1 style="margin: 0; color: #ffffff; font-size: 22px; font-weight: 700;">TuCampus</h1>
          </div>
          <div style="padding: 32px;">
            <h2 style="margin: 0 0 12px; color: #111827; font-size: 20px;">Hola, ${user.nombre}</h2>
            <p style="margin: 0 0 20px; color: #4b5563; font-size: 15px; line-height: 1.5;">
              Recibimos una solicitud para restablecer la contraseña de tu cuenta. Da clic en el botón para crear una nueva:
            </p>
            <div style="text-align: center; margin: 28px 0;">
              <a href="${resetLink}" style="background-color: #4f46e5; color: #ffffff; text-decoration: none; font-weight: 600; font-size: 15px; padding: 14px 32px; border-radius: 8px; display: inline-block;">
                Restablecer contraseña
              </a>
            </div>
            <p style="margin: 0 0 8px; color: #6b7280; font-size: 13px; line-height: 1.5;">
              Este enlace es válido por <strong>1 hora</strong>. Si tú no lo solicitaste, puedes ignorar este correo.
            </p>
            <p style="margin: 20px 0 0; color: #9ca3af; font-size: 12px; line-height: 1.5;">
              Si el botón no funciona, copia y pega este enlace en tu navegador:<br>
              <span style="word-break: break-all; color: #6b7280;">${resetLink}</span>
            </p>
          </div>
        </div>
      </div>
      `,
      );
    }
    res.json({ message: "Correo enviado si existe la cuenta." });
  } catch (error: any) {
    console.error(" ERROR FORGOT PASSWORD:", error);
    res.status(500).json({ message: "Error interno" });
  }
};

export const resetPassword = async (req: Request, res: Response) => {
  try {
    const { token, newPassword } = req.body;
    const decoded = leerProposito<{ id: string; ph?: string }>(token, "reset");
    const invalido = () =>
      res.status(400).json({ message: "El enlace expiró o es inválido." });

    if (!decoded?.id) return invalido();
    const user = await prisma.user.findUnique({
      where: { id: decoded.id },
      select: { id: true, password: true },
    });
    if (!user || decoded.ph !== huellaPassword(user.password)) return invalido();

    const hashed = await bcrypt.hash(newPassword, 10);
    await prisma.user.update({
      where: { id: decoded.id },
      data: { password: hashed },
    });
    await revocarSesiones(decoded.id);
    res.json({ message: "Contraseña restablecida" });
  } catch (error: any) {
    console.error(" ERROR RESET PASSWORD:", error);
    res.status(500).json({ message: "Error interno" });
  }
};

export const authController = {
  getPublicKeyEndpoint,
  register,
  verifyEmail,
  login,
  setup2FA,
  verify2FA,
  enable2FA,
  uploadSecureFile,
  getProfile,
  logout,
  changePassword,
  forgotPassword,
  resetPassword,
};
