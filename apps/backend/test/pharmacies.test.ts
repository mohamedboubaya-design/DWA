/**
 * Integration tests for the pharmacy pages and the on-duty rota. They need
 * DATABASE_URL to point at a database with the migrations applied. Every
 * pharmacy here is in a made-up wilaya, so the list tests only see their own.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createPool } from "../src/db";
import { startServer, testAccounts, type TestServer } from "./helpers";

const pool = createPool();
const accounts = testAccounts("pharmacies");
let server: TestServer;

const WILAYA = `Wilaya ${accounts.tag}`;
const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";
const HOUR = 3_600_000;

const fx = { owner: "", other: "", hydra: "", kouba: "", far: "" };

const pharmacy = (name: string, commune: string, location: { lat: number; lng: number } | null) => ({
  name,
  wilaya: WILAYA,
  commune,
  address: "1 Rue Test",
  phone: null,
  location,
  opening_hours: { mon_fri: "08:00-20:00", sat: "08:00-18:00", sun: "closed" },
});

/** A shift starting `fromHours` from now and lasting `hours`. */
function shift(fromHours: number, hours = 12, type = "night") {
  const start = new Date(Date.now() + fromHours * HOUR);
  return {
    duty_date: start.toISOString().slice(0, 10),
    shift_type: type,
    starts_at: start.toISOString(),
    ends_at: new Date(start.getTime() + hours * HOUR).toISOString(),
  };
}

const addShift = (pharmacyId: string, body: unknown, cookie: string | null = fx.owner) =>
  server.api("POST", `/pharmacies/${pharmacyId}/shifts`, { cookie, body });

const list = async (query: string) => {
  const res = await server.api("GET", `/pharmacies?wilaya=${encodeURIComponent(WILAYA)}${query}`);
  assert.equal(res.status, 200);
  return res.body as { id: string; name: string; distance_m?: number }[];
};

before(async () => {
  server = await startServer(pool);

  // one owner with two pharmacies (the second added by hand), one other owner
  const owner = await server.api("POST", "/auth/sign-up", {
    body: accounts.signUpBody({ pharmacy: pharmacy("Pharmacie Hydra", "Hydra", { lat: 36.742, lng: 3.034 }) }),
  });
  const other = await server.api("POST", "/auth/sign-up", {
    body: accounts.signUpBody({ pharmacy: pharmacy("Pharmacie Oran", "Es Senia", { lat: 35.697, lng: -0.633 }) }),
  });
  assert.equal(owner.status, 201);
  assert.equal(other.status, 201);
  fx.owner = owner.cookie ?? "";
  fx.other = other.cookie ?? "";
  fx.hydra = owner.body.pharmacies[0].id;
  fx.far = other.body.pharmacies[0].id;

  const kouba = await pool.query(
    `INSERT INTO pharmacies (owner_id, name, wilaya, commune, address, location)
     VALUES ($1, 'Pharmacie Kouba', $2, 'Kouba', '2 Rue Test', ST_SetSRID(ST_MakePoint(3.087, 36.728), 4326)::geography)
     RETURNING id`,
    [owner.body.user.id, WILAYA],
  );
  fx.kouba = kouba.rows[0].id;
});

after(async () => {
  await server?.close();
  // the rota goes with its pharmacy (ON DELETE CASCADE)
  await accounts.cleanup(pool);
  await pool.end();
});

describe("GET /pharmacies/:id", () => {
  test("returns the public details", async () => {
    const res = await server.api("GET", `/pharmacies/${fx.hydra}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.name, "Pharmacie Hydra");
    assert.deepEqual(res.body.location, { lat: 36.742, lng: 3.034 });
    assert.equal(res.body.opening_hours.sun, "closed");
    assert.equal(res.body.rating_count, 0);
    assert.equal(res.body.is_on_duty_now, false);
    assert.equal(res.body.next_shift, null);
    assert.equal(res.body.owner_id, undefined, "the owner's id stays private");
  });

  test("404 for an unknown pharmacy, 400 for a bad id", async () => {
    assert.equal((await server.api("GET", `/pharmacies/${UNKNOWN_ID}`)).status, 404);
    assert.equal((await server.api("GET", "/pharmacies/not-a-uuid")).status, 400);
  });
});

describe("GET /pharmacies", () => {
  test("lists by name, and filters by commune", async () => {
    assert.deepEqual(
      (await list("")).map((p) => p.name),
      ["Pharmacie Hydra", "Pharmacie Kouba", "Pharmacie Oran"],
    );
    assert.deepEqual(
      (await list("&commune=kouba")).map((p) => p.name),
      ["Pharmacie Kouba"],
    );
  });

  test("sorts by distance when given a point", async () => {
    // from Kouba: Kouba itself, then Hydra (about 5 km), then Oran (about 370 km)
    const rows = await list("&lat=36.728&lng=3.087");
    assert.deepEqual(
      rows.map((p) => p.name),
      ["Pharmacie Kouba", "Pharmacie Hydra", "Pharmacie Oran"],
    );
    assert.equal(rows[0].distance_m, 0);
    assert.ok(rows[1].distance_m! > 4_000 && rows[1].distance_m! < 7_000, `${rows[1].distance_m}`);
  });

  test("lat without lng is refused", async () => {
    assert.equal((await server.api("GET", "/pharmacies?lat=36.7")).status, 400);
  });
});

describe("on-duty shifts", () => {
  test("the owner adds a shift, and it shows on the pharmacy", async () => {
    const res = await addShift(fx.hydra, { ...shift(-1), notes: "Sonnez à la porte" });
    assert.equal(res.status, 201);
    assert.equal(res.body.shift_type, "night");

    const page = await server.api("GET", `/pharmacies/${fx.hydra}`);
    assert.equal(page.body.is_on_duty_now, true);
    assert.equal(page.body.next_shift.id, res.body.id);
    assert.equal(page.body.next_shift.notes, "Sonnez à la porte");
  });

  test("on_duty=true lists only pharmacies on duty right now", async () => {
    // Kouba's shift starts tomorrow, so it isn't on duty yet
    assert.equal((await addShift(fx.kouba, shift(24))).status, 201);
    assert.deepEqual(
      (await list("&on_duty=true")).map((p) => p.name),
      ["Pharmacie Hydra"],
    );

    const kouba = await server.api("GET", `/pharmacies/${fx.kouba}`);
    assert.equal(kouba.body.is_on_duty_now, false);
    assert.ok(kouba.body.next_shift, "the coming shift is shown");
  });

  test("the shift list is public and skips shifts that are over", async () => {
    await pool.query(
      `INSERT INTO pharmacy_on_duty_rotas (pharmacy_id, duty_date, shift_type, starts_at, ends_at)
       VALUES ($1, CURRENT_DATE - 3, 'weekend', now() - interval '3 days', now() - interval '2 days')`,
      [fx.kouba],
    );
    const res = await server.api("GET", `/pharmacies/${fx.kouba}/shifts`);
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 1);
    assert.equal(res.body[0].shift_type, "night");
  });

  test("one shift of each type per day", async () => {
    const res = await addShift(fx.hydra, shift(-1));
    assert.equal(res.status, 409);
    assert.equal(res.body.error, "unique_violation");
  });

  test("bad shifts are refused", async () => {
    const backwards = { ...shift(2), ends_at: new Date(Date.now()).toISOString() };
    assert.equal((await addShift(fx.hydra, backwards)).status, 400);
    assert.equal((await addShift(fx.hydra, shift(-30, 2))).status, 400, "already over");
    assert.equal((await addShift(fx.hydra, { ...shift(5), shift_type: "day" })).status, 400);
  });

  test("only the owner can add or remove a shift", async () => {
    assert.equal((await addShift(fx.hydra, shift(48), null)).status, 401);
    assert.equal((await addShift(fx.hydra, shift(48), fx.other)).status, 403);

    const added = await addShift(fx.hydra, shift(48, 12, "holiday"));
    assert.equal((await server.api("DELETE", `/shifts/${added.body.id}`, { cookie: fx.other })).status, 403);

    const removed = await server.api("DELETE", `/shifts/${added.body.id}`, { cookie: fx.owner });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.id, added.body.id);
    assert.equal((await server.api("DELETE", `/shifts/${added.body.id}`, { cookie: fx.owner })).status, 404);
  });
});

describe("PATCH /pharmacies/:id", () => {
  test("the owner changes only the fields sent", async () => {
    const res = await server.api("PATCH", `/pharmacies/${fx.hydra}`, {
      cookie: fx.owner,
      body: { address: "3 Rue Didouche Mourad", phone: "023 70 38 91", opening_hours: { mon_fri: "08:00-22:00", sat: "closed", sun: "closed" } },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.address, "3 Rue Didouche Mourad");
    assert.equal(res.body.phone, "023 70 38 91");
    assert.equal(res.body.opening_hours.mon_fri, "08:00-22:00");
    assert.equal(res.body.name, "Pharmacie Hydra", "name untouched");
    assert.deepEqual(res.body.location, { lat: 36.742, lng: 3.034 }, "location untouched");
  });

  test("moves the pin on the map", async () => {
    const res = await server.api("PATCH", `/pharmacies/${fx.hydra}`, {
      cookie: fx.owner,
      body: { location: { lat: 36.75, lng: 3.04 } },
    });
    assert.deepEqual(res.body.location, { lat: 36.75, lng: 3.04 });
  });

  test("refuses other people, unknown fields and bad hours", async () => {
    const patch = (body: unknown, cookie: string | null = fx.owner) =>
      server.api("PATCH", `/pharmacies/${fx.hydra}`, { cookie, body });

    assert.equal((await patch({ name: "Nope" }, null)).status, 401);
    assert.equal((await patch({ name: "Nope" }, fx.other)).status, 403);
    assert.equal((await patch({ wilaya: "Oran" })).status, 400, "wilaya can't be changed here");
    assert.equal((await patch({ opening_hours: { mon_fri: "8h-20h" } })).status, 400);
    assert.equal((await server.api("GET", `/pharmacies/${fx.hydra}`)).body.name, "Pharmacie Hydra");
  });
});
