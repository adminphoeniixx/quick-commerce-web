# Reports, background tasks and SMTP email

This guide is for the people who run and deploy QCP. It explains how reports are generated in the background, how they are emailed over SMTP, and how to set it all up.

## How it works

```
"Generate" button / schedule tick
   └─ ReportRun (queued) + TaskJob ── qcp-reports queue ──► worker: build file (CSV / XLSX / PDF)
                                                             ├─ failed  → ReportRun failed, no email
                                                             └─ done    → EmailJob (queued) + TaskJob ── qcp-reports ──► worker: SMTP send
                                                                                                                          ├─ sent (SMTP accepted, messageId)
                                                                                                                          ├─ retrying (temporary error, backoff)
                                                                                                                          └─ permanently_failed
```

- **Dependent steps run in order:** build the report, save the file, create the email, send it. An email is never created for a report that failed or has no file.
- **Independent work runs in parallel, with a cap:** due schedules (`REPORT_CONCURRENCY` at once), reports and emails in the worker (`REPORT_CONCURRENCY`), and DB writes inside imports (6 at once).
- **No duplicates:** every report, email and task has a unique idempotency key. The same request, a repeated queue delivery or a scheduler restart reuses the first row; it never makes a second report or email. Scheduled runs use the key `sched:<scheduleId>:<from>:<to>`.
- **Retries:**
  - **Retried** with exponential backoff (5 s, 10 s, 20 s… for email: `REPORT_EMAIL_RETRY_DELAY_MS`): timeouts, network errors and temporary SMTP replies (4xx).
  - **Never retried:** SMTP login failures, a bad host, rejected recipients, invalid input and a missing report file.
  - After `REPORT_EMAIL_MAX_RETRIES` attempts the status becomes `permanently_failed`. An admin can retry it from **Reports › Emails** or **Reports › Tasks**.
- **Crash recovery:** an hourly maintenance job puts back anything a crashed worker left "generating", "sending" or "running". It also deletes expired files and files no row points to.
- **"Sent" is not "delivered":** `sent` means the SMTP server accepted the message and returned a message ID. The receiving server can still bounce or filter it later. QCP does not track inbox delivery.

### Task inventory

| Task | Input | Output | Depends on | Retry-safe | Runs |
|---|---|---|---|---|---|
| `report.generate` | report type, period, format, brand | file + `ReportRun` summary | — | yes (idempotent per run) | worker, parallel (cap `REPORT_CONCURRENCY`) |
| `email.send` | `EmailJob` (recipients, subject) | SMTP message ID | `report.generate` completed | yes (status-guarded; a sent email is never re-sent) | worker, parallel (same cap) |
| `report-scheduler` | due `ReportSchedule` rows | `ReportRun`s | — | yes (compare-and-set on `nextRunAt` + execution key) | every minute, one BullMQ repeatable job |
| `report-maintenance` | — | expired files removed, stuck work reset | — | yes | hourly |
| Blinkit seller sync | connection | imported reports | — | yes | one per connection at a time (Blinkit rate limit; see below) |
| CSV/XLSX import rows | parsed rows | DB rows | SKU/listing lookup | yes (upserts) | 6 rows at once |

Blinkit Seller Hub calls stay at about one request every 2 seconds. A real seller account returned HTTP 429 at higher rates, so that work is never parallelized beyond this.

## Reports available

These reports can be built:
- Daily Sales
- Orders
- Revenue
- Cancelled & Returned Orders
- Failed Orders
- Inventory
- Low Stock Alert
- Customer Geography
- Ads Performance
- Daily Operations Summary
- Weekly Business Summary
- Monthly Management Summary

These reports cannot be built, because QCP has no data for them (the admin page lists them with the reason):
- Profit/margin: there is no cost price.
- Vendor
- Payment
- Refund amounts
- Named customers: Blinkit shares only the customer's city and state.

**Periods:** periods are calendar days in the report's timezone (default `Asia/Kolkata`).
- A daily schedule reports yesterday.
- A weekly schedule (Monday) reports last Monday to Sunday.
- A monthly schedule (on the 1st) reports last month.

**Missed schedules:** if the worker was down at the scheduled time, the next tick runs that schedule once, for the most recent period. Older missed periods are not back-filled; generate those by hand.

**Files:**
- Files are kept for `REPORT_FILE_EXPIRY_HOURS` in a private folder (`REPORT_STORAGE_DIR`), never under `/public`.
- A download needs a signed, expiring link and a signed-in owner/admin of the same organization.
- Attachments larger than `REPORT_EMAIL_MAX_ATTACHMENT_MB` are sent as a signed download link instead.
- A PDF shows the summary and the first `REPORT_PDF_MAX_ROWS` rows. Use Excel or CSV for full data.

**Access:** report generation, schedules, email history, tasks and SMTP status need `report:manage`. Only OWNER and ORG_ADMIN have it. Analysts and viewers get HTTP 403.

## SMTP setup

1. Get SMTP details from your email provider: host, port, username, password, and an allowed sender address.
2. Set the details as environment variables. Locally they go in `.env`. In production they go in the host's secret settings, for example Easypanel › Environment.
   ```env
   SMTP_HOST=smtp.yourprovider.com
   SMTP_PORT=587            # 587 = STARTTLS, 465 = SSL/TLS
   SMTP_SECURE=false        # true only for port 465
   SMTP_USER=reports@yourdomain.com
   SMTP_PASSWORD=…          # secret: never commit, never paste into code or tickets
   SMTP_FROM=reports@yourdomain.com
   SMTP_FROM_NAME=Quick Commerce Pulse
   ```
3. Restart the web app and the worker. The worker checks the SMTP login at start and logs either `worker.smtp_ok` or `worker.smtp_check_failed`. It sends no email for this check.
4. Open **Reports › SMTP**:
   - Press **Check connection** to test the connection and login.
   - Press **Send test email** to send a real one.
   - The password is never shown in the panel.

**Dry-run:** with `REPORT_EMAIL_DRY_RUN=true`, reports and emails go through every step, but nothing is sent. The email row is marked `sent` with a `dry-run-…` message ID, and the worker logs what it would have sent. Use it in development and staging.

If `SMTP_HOST` is not set and dry-run is off, report emails fail with `smtp_not_configured`. They never report a fake success.

## Commands

```bash
npm run db:deploy            # apply migrations (0029 adds TaskJob, ReportRun, EmailJob, schedule fields)
npm run dev                  # web app
npm run worker               # BullMQ worker: imports, syncs, reports, emails, report scheduler + maintenance
```

The report scheduler runs inside the worker. It is a BullMQ repeatable job that runs every minute; you do not need a separate process. Run one or more workers: the queue gives each tick to a single worker, and the compare-and-set on `nextRunAt` stops a schedule from running twice.

**Rollback of 0029:**
1. Run `prisma/migrations/0029_task_report_email/down.sql` by hand.
2. Delete the `0029_task_report_email` row from `_prisma_migrations`.

## Environment variables

See `.env.example`. Report-specific variables:

| Variable | Default | Meaning |
|---|---|---|
| `REPORT_DEFAULT_TIMEZONE` | `Asia/Kolkata` | timezone for periods and schedules |
| `REPORT_CONCURRENCY` | 5 | reports/emails processed at once per worker; due schedules handled at once |
| `REPORT_JOB_TIMEOUT_MS` | 300000 | a report taking longer fails (retryable) |
| `REPORT_EMAIL_MAX_RETRIES` | 3 | attempts per email |
| `REPORT_EMAIL_RETRY_DELAY_MS` | 5000 | first retry delay; doubles each attempt |
| `REPORT_EMAIL_DRY_RUN` | false | build and log, send nothing |
| `REPORT_EMAIL_MAX_ATTACHMENT_MB` | 10 | bigger files go as a signed link |
| `REPORT_FILE_EXPIRY_HOURS` | 24 | then the file is deleted and the run is `expired` |
| `REPORT_STORAGE_DIR` | `./storage/reports` | private file folder (needs a persistent volume in Docker) |
| `REPORT_SIGNING_SECRET` | `JWT_ACCESS_SECRET` | signs download links |
| `REPORT_LINK_TTL_SECONDS` | 3600 | lifetime of a download link |
| `REPORT_LOW_STOCK_DAYS` | 7 | days of cover below which an item is "low stock" |
| `SMTP_*` | — | see SMTP setup |

## Known limitations

- **Single-host file storage:** files live on local disk. With more than one web/worker host, mount `REPORT_STORAGE_DIR` on shared storage, or move it to object storage.
- **Queue fallback:** without Redis (local development only), reports and emails run in the web process with the same retry rules, and the scheduler does not run.
- **Cancelling:** a task that is already running is not stopped mid-way, so no half-written file or half-sent email is left behind. Only queued or retrying work can be cancelled.
