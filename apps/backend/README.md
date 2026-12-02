# DWA backend

Express + TypeScript API on top of the PostgreSQL schema in `database/`.

## Running

```bash
cd apps/backend
npm install
npm run dev        # http://localhost:4000
```

It reads `DATABASE_URL` from the `.env` at the repo root. Other settings:

| Variable            | Default | Notes                                        |
|---------------------|---------|----------------------------------------------|
| `PORT`              | 4000    |                                              |
| `DATABASE_SSL`      | on      | set to `false` for a local Postgres          |
| `DATABASE_POOL_MAX` | 10      |                                              |

## Tests

```bash
npm test
```

The tests are integration tests: they need a database with the migrations
applied (`npm run db:migrate` at the root). They create their own pharmacy,
medicine and batches and delete them at the end.

## Reservations

Stock locking and the status rules live in the database
(`fn_create_reservation`, `fn_close_reservation`, `trg_reservation_state_machine`);
the API validates input, picks the batch and maps database errors to HTTP codes.

| Method | Path                               | Body                                                                  |
|--------|------------------------------------|-----------------------------------------------------------------------|
| POST   | `/reservations`                    | `pharmacy_id, medicine_id, quantity (1-5), full_name, phone, with_deposit` |
| GET    | `/reservations/:id`                | reservation with pharmacy, medicine and batch                         |
| GET    | `/pharmacies/:id/reservations`     | `?status=a,b` (defaults to the three active statuses)                 |
| PATCH  | `/reservations/:id`                | `status: confirmed_held \| ready_for_pickup`                          |
| POST   | `/reservations/:id/close`          | `status: completed \| cancelled`                                      |

Status flow:

```
pending_payment -> confirmed_held -> ready_for_pickup -> completed
       \                 \                  \
        +-----------------+------------------+--> cancelled | expired
```

A deposit gives a 4-hour hold, otherwise 2 hours. Every 60 seconds the server
calls `fn_expire_due_reservations()` (`src/reservations/expiry.ts`), which
expires holds that ran out and gives their boxes back.

Design and diagrams: `docs/architecture/reservations.md`.
Test report: `docs/testing/reservations-test-report.md`.

Errors come back as `{ "error": code, "message": text }`:

| Status | `error`                                    |
|--------|--------------------------------------------|
| 400    | `validation_failed`                        |
| 404    | `not_found`                                |
| 409    | `insufficient_stock`, `expired_batch`, `illegal_transition` |

## Pharmacist accounts

Only pharmacists have accounts; patients stay guests. Code: `src/auth/`.

| Method | Path              | Body                                                                 |
|--------|-------------------|----------------------------------------------------------------------|
| POST   | `/auth/sign-up`   | `full_name, email, phone, password, license_number, license_file, pharmacy: { name, wilaya, commune, address, phone, location: { lat, lng }, opening_hours }` |
| POST   | `/auth/sign-in`   | `email, password`                                                    |
| POST   | `/auth/sign-out`  |                                                                      |
| GET    | `/auth/me`        | the signed-in account                                                |

Sign-up creates the `users` row (role `pharmacist`), the `pharmacist_verifications`
row (`pending` until an admin reviews it) and the pharmacy it owns, in one
transaction, then signs the pharmacist in. Sign-up, sign-in and `/auth/me` all
return `{ user, pharmacies, verification }`.

**Licence document.** `license_file` is the file as a data URL, what
`FileReader.readAsDataURL(file)` gives (`"data:application/pdf;base64,…"`).
PDF, JPEG, PNG or WebP, at most 5 MB, the same limit as the sign-up form; the
type is checked from the file's bytes, not its name. It is stored in the
private Supabase Storage bucket `licences` (created on first use) at
`licences/<user id>/licence.<ext>`, and that path is saved in
`pharmacist_verifications.document_storage_path`. If sign-up fails after the
upload, the file is deleted. Admins can open the documents in the Supabase
dashboard (Storage → licences). Sign-up accepts bodies up to 8 MB; every
other route keeps the 100 kB default.

The session is a JWT (HS256) in an httpOnly, `SameSite=Lax` cookie named
`dwa_session` that lasts 12 hours. Passwords are hashed with scrypt. Both use
`node:crypto`, so there are no extra packages.

| Variable         | Notes                                                                 |
|------------------|-----------------------------------------------------------------------|
| `SESSION_SECRET` | at least 32 characters; required in production. Without it, development uses a random one and everyone is signed out when the server restarts. Generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `SUPABASE_URL`   | the project URL, `https://<project-ref>.supabase.co`                  |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase dashboard → Project Settings → API Keys: the `service_role` key (or a new `sb_secret_…` key). Server only: never in the frontend or in git. Both are required in production; without them, development keeps licence documents in memory. |

To protect a route, add the `signedIn` middleware from `app.ts` to it, then
call `assertOwnsPharmacy(pool, signedInUser(req), pharmacyId)` from
`src/auth/session.ts` before touching a pharmacy's data.

The demo pharmacists from the database seed have placeholder passwords and
can't sign in; create an account with `/auth/sign-up` instead.

## Pharmacy stock (dashboard)

Every route needs a signed-in pharmacist who owns the pharmacy or batch.
Stock is per batch (`pharmacy_stock`): each row has its own expiry date and
quantity. Code: `src/stock/`.

| Method | Path                     | Body                                                                          |
|--------|--------------------------|-------------------------------------------------------------------------------|
| GET    | `/pharmacies/:id/stock`  | the pharmacy's batches with medicine name, available boxes and `stock_status` |
| POST   | `/pharmacies/:id/stock`  | `medicine_id, batch_barcode, production_date, expiry_date, total_quantity, price_dzd, low_stock_threshold` |
| PATCH  | `/stock/:id`             | `total_quantity` (the + / − buttons)                                          |
| DELETE | `/stock/:id`             | returns the deleted batch                                                     |
| GET    | `/medicines?q=…`         | search the national catalogue by name, active ingredient or barcode (for the "add a batch" picker) |

| Status | `error`                  | When                                                        |
|--------|--------------------------|-------------------------------------------------------------|
| 401    | `unauthorized`           | no valid session cookie                                     |
| 401    | `invalid_credentials`    | wrong email or password (the same for both)                 |
| 403    | `forbidden`              | the pharmacy belongs to another account                     |
| 409    | `email_taken`            | sign-up with an email that already has an account           |
| 409    | `unique_violation`       | licence number already registered, or the same batch twice  |
| 409    | `check_violation`        | total set below the boxes reservations are holding          |
| 409    | `foreign_key_violation`  | deleting a batch that reservations point at                 |
| 413    | `payload_too_large`      | body over the limit (8 MB for sign-up, 100 kB elsewhere)    |
| 503    | `storage_unavailable`    | the licence document couldn't be stored; nothing was created |

Tests: `test/auth.test.ts` and `test/stock.test.ts` need the database, like the
reservation tests; they keep licence documents in memory, never in the real
bucket. `test/auth-crypto.test.ts` and `test/licence.test.ts` need neither:
`npx tsx --test test/auth-crypto.test.ts test/licence.test.ts`.
