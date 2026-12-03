import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { openingHours } from "../auth/auth.routes";
import { signedInUser } from "../auth/session";
import type { PharmacyService } from "./pharmacies.service";

const idParam = z.object({ id: z.uuid() });
const point = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });

const listQuery = z
  .object({
    wilaya: z.string().trim().min(2).max(60).optional(),
    commune: z.string().trim().min(2).max(80).optional(),
    on_duty: z.enum(["true", "false"]).default("false"),
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100),
  })
  .refine((q) => (q.lat === undefined) === (q.lng === undefined), { message: "send lat and lng together" });

// Same limits as sign-up. Wilaya and commune stay as they were registered.
const changesBody = z
  .strictObject({
    name: z.string().trim().min(2).max(120),
    address: z.string().trim().min(3).max(250),
    phone: z.string().trim().regex(/^\+?[\d\s.\-()]{6,30}$/, "not a phone number").nullable(),
    location: point.nullable(),
    opening_hours: openingHours,
  })
  .partial();

const shiftBody = z
  .object({
    duty_date: z.iso.date(),
    shift_type: z.enum(["night", "weekend", "holiday"]),
    starts_at: z.iso.datetime({ offset: true }),
    ends_at: z.iso.datetime({ offset: true }),
    notes: z.string().trim().max(300).nullable().default(null),
  })
  .refine((s) => Date.parse(s.ends_at) > Date.parse(s.starts_at), { path: ["ends_at"], message: "must be after starts_at" })
  .refine((s) => Date.parse(s.ends_at) > Date.now(), { path: ["ends_at"], message: "this shift is already over" });

/**
 * Pharmacy details and the on-duty rota (pharmacies de garde). Reading is
 * public; changing a pharmacy or its rota needs its signed-in owner.
 */
export function pharmaciesRouter(service: PharmacyService, signedIn: RequestHandler): Router {
  const router = Router();

  router.get("/pharmacies", async (req, res) => {
    const q = listQuery.parse(req.query);
    res.json(
      await service.list({
        wilaya: q.wilaya,
        commune: q.commune,
        onDutyOnly: q.on_duty === "true",
        near: q.lat !== undefined && q.lng !== undefined ? { lat: q.lat, lng: q.lng } : undefined,
        limit: q.limit,
      }),
    );
  });

  router.get("/pharmacies/:id", async (req, res) => {
    const { id } = idParam.parse(req.params);
    res.json(await service.get(id));
  });

  router.patch("/pharmacies/:id", signedIn, async (req, res) => {
    const { id } = idParam.parse(req.params);
    const changes = changesBody.parse(req.body);
    res.json(await service.update(signedInUser(req), id, changes));
  });

  router.get("/pharmacies/:id/shifts", async (req, res) => {
    const { id } = idParam.parse(req.params);
    res.json(await service.shifts(id));
  });

  router.post("/pharmacies/:id/shifts", signedIn, async (req, res) => {
    const { id } = idParam.parse(req.params);
    const shift = shiftBody.parse(req.body);
    res.status(201).json(await service.addShift(signedInUser(req), id, shift));
  });

  router.delete("/shifts/:id", signedIn, async (req, res) => {
    const { id } = idParam.parse(req.params);
    res.json(await service.removeShift(signedInUser(req), id));
  });

  return router;
}
