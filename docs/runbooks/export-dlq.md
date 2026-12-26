# Runbook: Export Dead-Letter Queue

**Severity:** P2 — export jobs have exhausted retries and users cannot retrieve their exports
**Owner:** On-call backend engineer
**Related docs:** [Export API and DLQ](../export.md) · [Background job dead letters](./jobs-dead-letters.md) · [Operations Guide](../operations.md)

---

## Symptoms

- Users report exports stuck in `failed` status or repeated export failures.
- `export_dlq_entries` contains rows, or its count is growing.
- Logs contain `exports.job_failed`; permanent failures are persisted with a
  `failure_reason` of `serialization_error`, `data_fetch_error`, or `unknown_error`.

The export DLQ is persisted in Postgres. It is separate from the generic
per-process `/api/jobs/deadletters` queue; that endpoint does **not** inspect or
replay `export_dlq_entries`.

## Diagnosis

Use the production API base URL and a valid token. Admin tokens can inspect any
export status; a non-admin token can inspect only its own export.

### Check system and job status

```bash
curl -sS --fail-with-body "$API_BASE/api/health/deep" \
  -H "Authorization: Bearer $ADMIN_TOKEN" | jq '.details.jobs'

curl -sS --fail-with-body "$API_BASE/api/exports/status/$JOB_ID" \
  -H "Authorization: Bearer $EXPORT_OWNER_OR_ADMIN_TOKEN" | jq
```

`$API_BASE` is the origin (for example `https://api.example.com`), without a
trailing slash. The status response includes `status`, `attempts`, `maxAttempts`,
and, for failed jobs, the sanitized `error`.

### Inspect persisted entries

Run these queries against the production Postgres database using a read-only
account where possible:

```sql
-- DLQ depth and age, grouped by the service's failure classifications
SELECT failure_reason, COUNT(*) AS entries, MIN(failed_at) AS oldest,
       MAX(failed_at) AS newest
FROM export_dlq_entries
GROUP BY failure_reason
ORDER BY entries DESC;

-- Recent entries and associated export state
SELECT d.job_id, d.job_type, d.failure_reason, d.error_message,
       d.attempt_count, d.failed_at, d.sanitised_context,
       j.status, j.attempts, j.max_attempts, j.scope, j.format
FROM export_dlq_entries AS d
LEFT JOIN export_jobs AS j ON j.id = d.job_id
ORDER BY d.failed_at DESC
LIMIT 50;
```

Capture the target row and its corresponding `export_jobs` values before
re-driving. A missing `export_jobs` row is an orphan: do not requeue it.
`sanitised_context` is privacy-filtered; do not try to recover user IDs from it.

### Classify the failure

- `data_fetch_error`: check Postgres connectivity and the relevant data query.
- `serialization_error`: check export scope/format/data shape and recent
  serializer changes.
- `unknown_error`: correlate the job's `failed_at` with application logs,
  deployment events, and S3/configuration health.

Fix the underlying cause before re-driving. If no corresponding failure is
visible, inspect application logs around `failed_at` for `exports.job_failed`.

## Remediation

Use the admin-only export DLQ endpoints. They require `authenticate` +
`requireAdmin` and only expose sanitized DLQ metadata (opaque user tokens, no
export payload/PII).

```bash
# List DLQ entries (limit <= 100). Response: { entries, depth }
curl -sS --fail-with-body "$API_BASE/api/exports/admin/dlq?limit=50" \
  -H "Authorization: Bearer $ADMIN_TOKEN" | jq

# Inspect one entry
curl -sS --fail-with-body "$API_BASE/api/exports/admin/dlq/$JOB_ID" \
  -H "Authorization: Bearer $ADMIN_TOKEN" | jq

# Requeue one reviewed entry (returns 202; 404 unknown; 409 if queued/running/done)
curl -sS --fail-with-body -X POST "$API_BASE/api/exports/admin/dlq/$JOB_ID/requeue" \
  -H "Authorization: Bearer $ADMIN_TOKEN" | jq
```

`POST /api/exports/admin/dlq/:jobId/requeue` resets attempts, removes the DLQ row,
enqueues `export.generate` through the job system, and writes an
`export.dlq.requeue` audit log entry. Do not requeue orphaned entries (missing
`export_jobs` record); the endpoint returns 404 in that case.
## Rollback

Requeue is not automatically reversible: it removes the DLQ row and resets the
job's attempt count. If the worker has **not** started processing, stop that
worker and restore the saved `export_jobs` values and captured DLQ row in a
single transaction. Use the exact values captured during diagnosis; do not
reconstruct or replace the sanitized context:

```sql
BEGIN;

UPDATE export_jobs
SET status = 'failed',
    attempts = <PREVIOUS_ATTEMPTS>,
    completed_at = <PREVIOUS_COMPLETED_AT>,
    error = '<PREVIOUS_ERROR>'
WHERE id = '<JOB_ID>';

INSERT INTO export_dlq_entries
  (job_id, job_type, failure_reason, error_message, attempt_count, failed_at, sanitised_context)
VALUES
  ('<JOB_ID>', '<JOB_TYPE>', '<FAILURE_REASON>', '<DLQ_ERROR>',
   <DLQ_ATTEMPT_COUNT>, '<FAILED_AT>', '<SANITISED_CONTEXT_JSON>'::jsonb)
ON CONFLICT (job_id) DO NOTHING;

COMMIT;
```

If processing has started, do not restore stale state or delete a completed
result. Stop further retries, preserve current DB/log evidence, and escalate.

## Escalation

Escalate to the export-service owner and Platform/Database on-call when the
failure persists after the suspected dependency or code regression is fixed,
the DLQ continues growing, a requeued job fails again, or an orphaned entry is
found. Include job ID, failure reason, attempt count, timestamps, sanitized
error/context, relevant logs, and the result of the export status endpoint.
Never include bearer tokens or raw user identifiers in the incident record.

## Post-incident Checklist

- [ ] Confirm the underlying failure is fixed before replaying remaining jobs.
- [ ] Confirm requeued exports progress using `/api/exports/status/:jobId`.
- [ ] Confirm `export_dlq_entries` depth is stable or decreasing.
- [ ] Check logs for new `exports.job_failed` events.
- [ ] Record affected job IDs, actions, and outcome; file a follow-up for recurring failures.
- [ ] Review whether alerting, retry policy, or export tests need improvement.


