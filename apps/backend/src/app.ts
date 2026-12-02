import express from "express";
import type { Pool } from "pg";
import { authRouter } from "./auth/auth.routes";
import { requirePharmacist } from "./auth/session";
import { sessionSecret } from "./auth/token";
import { ApiError, errorHandler } from "./errors";
import { reservationsRouter } from "./reservations/reservations.routes";
import { ReservationService } from "./reservations/reservations.service";
import { stockRouter } from "./stock/stock.routes";
import { StockService } from "./stock/stock.service";

export function createApp(pool: Pool) {
  const app = express();
  app.use(express.json());

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.use(reservationsRouter(new ReservationService(pool)));

  // Pharmacist accounts and the dashboard's stock. `signedIn` is the check to
  // add to any route that only a pharmacist may call.
  const secret = sessionSecret();
  const signedIn = requirePharmacist(pool, secret);
  app.use(authRouter(pool, secret, signedIn));
  app.use(stockRouter(new StockService(pool), signedIn));

  app.use((req) => {
    throw new ApiError(404, "not_found", `No route for ${req.method} ${req.path}`);
  });
  app.use(errorHandler);

  return app;
}
