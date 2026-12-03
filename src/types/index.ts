import * as express from "express";

declare global {
  namespace Express {
    interface Request {
      user?: {
        id: string;
        rol: string;
        email: string;
        nombre: string;
        /** Id de la fila en auth.Session (ausente en tokens antiguos). */
        sid?: string;
      };
    }
  }
}
