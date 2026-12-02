import express from "express";
import type { Pool } from "pg";
import { alertsRouter } from "./alerts/alerts.routes";
import { AlertService } from "./alerts/alerts.service";
import { ApiError, errorHandler } from "./errors";
import { type PaymentProvider, providerFromEnv } from "./payments/chargily";
import { chargilyWebhookRouter, paymentsRouter } from "./payments/payments.routes";
import { PaymentService } from "./payments/payments.service";
import { ratingsRouter } from "./ratings/ratings.routes";
import { RatingService } from "./ratings/ratings.service";
import { reservationsRouter } from "./reservations/reservations.routes";
import { ReservationService } from "./reservations/reservations.service";

// the tests pass these; the real server takes them from .env
export interface AppOptions {
  paymentProvider?: PaymentProvider;
  chargilySecret?: string;
  frontendUrl?: string;
}

export function createApp(pool: Pool, options: AppOptions = {}) {
  const app = express();

  const frontendUrl = options.frontendUrl ?? process.env.FRONTEND_URL ?? "http://localhost:3000";
  const payments = new PaymentService(pool, options.paymentProvider ?? providerFromEnv(frontendUrl), frontendUrl);
  // before express.json(), the webhook needs the raw body
  app.use(chargilyWebhookRouter(payments, options.chargilySecret ?? process.env.CHARGILY_SECRET_KEY));

  app.use(express.json());

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.use(reservationsRouter(new ReservationService(pool)));
  app.use(alertsRouter(new AlertService(pool)));
  app.use(paymentsRouter(payments));
  app.use(ratingsRouter(new RatingService(pool)));

  app.use((req) => {
    throw new ApiError(404, "not_found", `No route for ${req.method} ${req.path}`);
  });
  app.use(errorHandler);

  return app;
}
