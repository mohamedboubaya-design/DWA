# DWA backend

Express + TypeScript API on top of the PostgreSQL schema in `database/`.

## Running

```bash
cd apps/backend
npm install
npm run dev        # http://localhost:4000
npm run worker     # background jobs (alerts, reminders), in a second terminal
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
| `WORKER_CONCURRENCY` | 2      | jobs one worker runs at the same time        |
| `CHARGILY_SECRET_KEY` | none  | without it, payments use the demo page       |
| `CHARGILY_MODE`     | test    | `live` only with live keys                   |
| `FRONTEND_URL`      | http://localhost:3000 | where Chargily sends the patient back |

## Tests

```bash
npm test
```

Most tests are integration tests: they need a database with the migrations
applied (`npm run db:migrate` at the root). They create their own pharmacy,
medicine and batches and delete them at the end. `test/chargily.test.ts` is
unit tests only (no database, no network).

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

## Alerts and background jobs

Patients can ask to be told when a medicine is back in stock, or to be
reminded before their treatment runs out. The SMS go out from a separate
process, the worker (`npm run worker`), through the `jobs` table
(`database/migrations/003_jobs_and_alerts.sql`).

| Method | Path          | Body                                                                 |
|--------|---------------|----------------------------------------------------------------------|
| POST   | `/alerts`     | `type: back_in_stock`, `medicine_id, phone`, optional `pharmacy_id, full_name` |
| POST   | `/alerts`     | `type: refill_reminder`, `medicine_id, phone, refill_interval_days, days_left` |
| GET    | `/alerts/:id` | `?phone=`                                                            |
| PATCH  | `/alerts/:id` | `phone, refilled: true` (a new box was bought)                       |
| DELETE | `/alerts/:id` | `phone`                                                              |

How it fits together:

```
stock comes back  -> trigger queues 'back_in_stock'  -> worker finds the alerts -> 'notify' job per patient -> SMS
every day 09:00   -> scheduler queues 'refill_reminders' -> due reminders        -> 'notify' job per patient -> SMS
```

- A wrong phone gets the same 404 as an unknown alert.
- Back-in-stock alerts are used once; reminders repeat every `refill_interval_days`.
- Several workers can run at once: jobs are taken with `FOR UPDATE SKIP LOCKED`,
  a job whose worker dies comes back when its lease ends, and failed jobs are
  retried with a growing wait, up to 5 times.
- No SMS provider yet: the worker prints the messages (number partly hidden).

Design: `docs/architecture/alerts-and-jobs.md`.
Test report: `docs/testing/alerts-and-jobs-test-report.md`.

## Payments (reservation deposit)

A reservation made with `with_deposit: true` gets a 4-hour hold and waits in
`pending_payment` until its 100 DZD deposit is paid through Chargily.

| Method | Path                         | Body / notes                                                     |
|--------|------------------------------|------------------------------------------------------------------|
| POST   | `/payments/checkout`         | `reservation_id, phone` → `{ payment_id, checkout_url, mode }`   |
| POST   | `/payments/webhook`          | called by Chargily, signed (`signature` header, HMAC-SHA256)    |
| GET    | `/payments/:id`              | the payments row, for the page that waits for confirmation      |
| POST   | `/payments/:id/demo-settle`  | `outcome: paid \| failed`; only without `CHARGILY_SECRET_KEY`   |

```
patient clicks "pay"  -> POST /payments/checkout -> payments row 'pending' -> Chargily page
Chargily              -> POST /payments/webhook  -> payment 'paid' + reservation 'confirmed_held'
```

- The webhook is the only thing that marks a deposit paid. The browser coming
  back on the success URL proves nothing.
- The phone number must match the reservation's; otherwise the answer is 404.
- A second click reuses the pending payment and the same Chargily page.
- The webhook is idempotent: the payment row is locked and only a `pending`
  payment changes, so a repeated delivery returns `duplicate` and does nothing.
- If the money arrives after the hold ran out, the payment is still recorded
  as `paid`, the reservation is not revived and the outcome is
  `paid_needs_refund` (refund by hand, then set the row to `refunded`).
- Set the webhook URL in the Chargily dashboard to `<api>/payments/webhook`.

Design and diagrams: `docs/architecture/payments.md`.
Test report: `docs/testing/payments-test-report.md`.

Payment errors: 409 `not_payable` (no deposit, hold over, not pending),
409 `already_paid`, 403 `bad_signature`, 502 `payment_provider_error`,
503 when the webhook has no key.

## Ratings

Once a reservation is completed (the boxes were picked up), the patient can
rate the pharmacy from 1 to 5 stars, with an optional comment.

| Method | Path                         | Body / notes                                  |
|--------|------------------------------|-----------------------------------------------|
| POST   | `/reservations/:id/rating`   | `phone, rating (1-5), comment?` (500 chars)   |
| GET    | `/reservations/:id/rating`   | `?phone=`                                      |
| GET    | `/pharmacies/:id/ratings`    | `rating_avg, count, reviews` (20 latest comments) |

- One rating per reservation, only after pickup. The database already
  enforces both (`trg_check_rating_completed`, UNIQUE `reservation_id`) and
  recomputes `pharmacies.rating_avg`; the API checks first to give clear errors.
- The pharmacy and the patient come from the reservation, never from the request.
- Public reviews show stars, comment and date, nothing about who wrote them.

Design: `docs/architecture/ratings.md`.
Test report: `docs/testing/ratings-test-report.md`.
