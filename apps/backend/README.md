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
| `WORKER_CONCURRENCY` | 2      | jobs one worker runs at the same time        |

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
