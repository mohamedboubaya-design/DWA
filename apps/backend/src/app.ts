import express from "express";
import type { Pool } from "pg";
import { authRouter } from "./auth/auth.routes";
import { licenceStorageFromEnv, type LicenceStorage } from "./auth/licence-storage";
import { requirePharmacist } from "./auth/session";
import { sessionSecret } from "./auth/token";
import { ApiError, errorHandler } from "./errors";
import { reservationsRouter } from "./reservations/reservations.routes";
import { ReservationService } from "./reservations/reservations.service";
import { stockRouter } from "./stock/stock.routes";
import { StockService } from "./stock/stock.service";

export interface AppOptions {
  /** Where licence documents go. Defaults to Supabase Storage, or memory without Supabase keys. */
  licenceStorage?: LicenceStorage;
}

export function createApp(pool: Pool, options: AppOptions = {}) {
  const app = express();
  // Sign-up carries the licence document (up to 5 MB, about 7 MB as base64),
  // so it gets a bigger limit than every other route.
  app.use("/auth/sign-up", express.json({ limit: "8mb" }));
  app.use(express.json());

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.use(reservationsRouter(new ReservationService(pool)));

  // Pharmacist accounts and the dashboard's stock. `signedIn` is the check to
  // add to any route that only a pharmacist may call.
  const secret = sessionSecret();
  const signedIn = requirePharmacist(pool, secret);
  app.use(authRouter(pool, secret, signedIn, options.licenceStorage ?? licenceStorageFromEnv()));
  app.use(stockRouter(new StockService(pool), signedIn));

  app.use((req) => {
    throw new ApiError(404, "not_found", `No route for ${req.method} ${req.path}`);
  });
  app.use(errorHandler);

  return app;
}
