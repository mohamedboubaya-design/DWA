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
| `SUPABASE_SERVICE_ROLE_KEY` | none | with `SUPABASE_URL`: images go to Supabase Storage |
| `PRESCRIPTIONS_BUCKET` | prescriptions | a private bucket                     |
| `FILES_SECRET`      | random  | signs local image links (no Supabase)        |
| `UPLOADS_DIR`       | `.uploads/` | where local images go                    |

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

## Prescriptions

A patient sends a photo of their prescription; the pharmacies of their
wilaya answer whether they have it, have part of it, or don't, and can
refer them to another pharmacy.

| Method | Path                            | Body / notes                                                        |
|--------|---------------------------------|---------------------------------------------------------------------|
| POST   | `/prescriptions`                | `phone, wilaya, image` (data URL, JPEG/PNG/WebP, 5 MB), optional `notes, full_name` |
| GET    | `/prescriptions/:id`            | `?phone=`; the prescription, an image link, every answer          |
| PATCH  | `/prescriptions/:id`            | `phone, status: closed`                                             |
| GET    | `/pharmacies/:id/prescriptions` | the pharmacist's inbox: open, same wilaya, last 7 days              |
| POST   | `/prescriptions/:id/responses`  | `pharmacy_id, pharmacist_id, availability_status, response_notes?, referred_pharmacy_id?` |

Status: `uploaded` → `answered` (first answer) → `closed` (by the patient).

- Images are health data: they're never public. The API only gives out
  links that expire after 5 minutes (Supabase signed URLs, or `/files/...`
  links signed with HMAC when running without Supabase).
- The file type is read from the image's first bytes, not from its label.
- The pharmacist inbox has no patient name or phone.
- A pharmacy answers once (`uq_prescription_response_per_pharmacy`,
  migration 004), only for its own wilaya, and only its pharmacist can.

Design: `docs/architecture/prescriptions.md`.
Test report: `docs/testing/prescriptions-test-report.md`.
