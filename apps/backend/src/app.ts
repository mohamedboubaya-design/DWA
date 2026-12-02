import express from "express";
import type { Pool } from "pg";
import { ApiError, errorHandler } from "./errors";
import { localFilesRouter, prescriptionsRouter, prescriptionUploadRouter } from "./prescriptions/prescriptions.routes";
import { PrescriptionService } from "./prescriptions/prescriptions.service";
import { reservationsRouter } from "./reservations/reservations.routes";
import { ReservationService } from "./reservations/reservations.service";
import { type ImageStore, imageStoreFromEnv, LocalImageStore } from "./storage/images";

export interface AppOptions {
  imageStore?: ImageStore; // tests pass a temporary folder; otherwise Supabase or .uploads/ from .env
}

export function createApp(pool: Pool, options: AppOptions = {}) {
  const app = express();

  const images = options.imageStore ?? imageStoreFromEnv();
  const prescriptions = new PrescriptionService(pool, images);
  // before express.json(), it needs a bigger size limit
  app.use(prescriptionUploadRouter(prescriptions));

  app.use(express.json());

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.use(reservationsRouter(new ReservationService(pool)));
  app.use(prescriptionsRouter(prescriptions));
  if (images instanceof LocalImageStore) app.use(localFilesRouter(images));

  app.use((req) => {
    throw new ApiError(404, "not_found", `No route for ${req.method} ${req.path}`);
  });
  app.use(errorHandler);

  return app;
}
