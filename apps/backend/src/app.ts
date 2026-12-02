import express from "express";
import type { Pool } from "pg";
import { ApiError, errorHandler } from "./errors";
import { ratingsRouter } from "./ratings/ratings.routes";
import { RatingService } from "./ratings/ratings.service";
import { reservationsRouter } from "./reservations/reservations.routes";
import { ReservationService } from "./reservations/reservations.service";

export function createApp(pool: Pool) {
  const app = express();
  app.use(express.json());

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.use(reservationsRouter(new ReservationService(pool)));
  app.use(ratingsRouter(new RatingService(pool)));

  app.use((req) => {
    throw new ApiError(404, "not_found", `No route for ${req.method} ${req.path}`);
  });
  app.use(errorHandler);

  return app;
}
