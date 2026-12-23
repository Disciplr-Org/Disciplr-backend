# Performance Testing

This document describes the performance smoke testing infrastructure for the Disciplr backend API.

## Overview

Performance smoke tests are automated tests that detect performance regressions in key list endpoints. They help identify:

- **N+1 query problems**: When the number of database queries grows linearly with the dataset size
- **Missing indexes**: When queries perform full table scans instead of using indexes
- **Slow response times**: When endpoints exceed acceptable response time thresholds

These tests run in CI with conservative thresholds to avoid flakiness while still catching significant performance issues.

## Test Coverage

### Endpoints Tested

1. **`GET /api/vaults`** - Vault listing endpoint
   - No pagination
   - With pagination
   - With sorting
   - With filtering
   - Combined operations

2. **`GET /api/transactions`** - Transaction listing endpoint
   - First page
   - Cursor pagination
   - Type filtering
   - Date range filtering
   - Vault-specific listing
   - Deep pagination

3. **`GET /api/analytics/*`** - Analytics endpoints
   - Summary
   - Overview
   - Vaults analytics
   - Vault-specific analytics
   - Milestone trends
   - Behavior analytics

### Test Data Volumes

- **Vaults**: 1,000 records
- **Transactions**: 5,000 records
- **Users**: Created as needed for foreign key relationships

These volumes are realistic for smoke testing while keeping test execution time reasonable.

## Performance Thresholds

### Current Per-Endpoint Budgets

Budgets are defined in `src/tests/helpers/performanceHelpers.ts` as
`ENDPOINT_PERFORMANCE_BUDGETS`. Endpoint tests should call `getPerformanceBudget()`
instead of duplicating threshold literals.

| Endpoint scenario | Max response time | Max query count | Expected index coverage |
| --- | ---: | ---: | --- |
| `vaults.list` | 750ms | 4 | `idx_vaults_status_end_date`, `idx_vaults_end_date` |
| `vaults.deepPagination` | 1200ms | 6 | `idx_vaults_status_end_date` |
| `vaults.combinedSortFilter` | 900ms | 5 | `idx_vaults_status_end_date` |
| `transactions.list` | 900ms | 5 | `idx_transactions_stellar_timestamp` |
| `transactions.cursorPagination` | 1000ms | 5 | `idx_transactions_stellar_timestamp` |
| `transactions.byVault` | 900ms | 5 | `idx_transactions_stellar_timestamp` |
| `transactions.combinedSortFilter` | 1100ms | 6 | `idx_transactions_type_created_at`, `idx_transactions_stellar_timestamp` |
| `analytics.summary` | 350ms | 2 | constant-time summary path |
| `analytics.overview` | 250ms | 1 | no DB read expected |
| `analytics.vaults` | 350ms | 2 | `idx_vaults_status_end_date` |
| `analytics.milestoneTrends` | 650ms | 3 | in-memory milestone event scan |
| `analytics.behavior` | 650ms | 3 | in-memory milestone event scan |

### Threshold Philosophy

Thresholds are set conservatively to:
- Avoid false positives in CI environments with variable performance
- Still catch significant regressions (e.g., N+1 queries, missing indexes)
- Allow for reasonable overhead from test infrastructure

### Tuning Thresholds

If tests become flaky or too lenient:

1. **Analyze actual performance**: Run tests locally and review logs
2. **Check for regressions**: Compare current vs. historical performance
3. **Adjust thresholds**: Update `ENDPOINT_PERFORMANCE_BUDGETS` in `src/tests/helpers/performanceHelpers.ts`
4. **Document changes**: Update this file with rationale

Example threshold adjustment:

```typescript
const thresholds = getPerformanceBudget('transactions.combinedSortFilter', {
  maxResponseTime: 950, // tightened after observing stable CI p95
})
```

## Running Performance Tests

### Locally

Run all performance tests:

```bash
npm test -- --testPathPattern=performance
```

Run the endpoint budget performance test (the only performance test file currently in `src/tests/performance/`):

```bash
npm test -- src/tests/performance/endpointBudgets.perf.test.ts
```

### In CI

Performance tests run as part of the standard test suite:

```bash
npm test
```

To run only performance tests in CI:

```bash
npm test -- --testPathPattern=performance --maxWorkers=1
```

**Note**: Use `--maxWorkers=1` to avoid resource contention that could affect timing measurements.

## Test Infrastructure

### Helper Utilities

Located in `src/tests/helpers/performanceHelpers.ts`:

#### `measurePerformance(operation, thresholds)`

Measures response time for an async operation and validates against thresholds.

```typescript
const result = await measurePerformance(
  async () => {
    await request(app).get('/api/vaults').expect(200)
  },
  { maxResponseTime: 2000 }
)
```

#### `measureEndpointPerformance(db, operation, thresholds)`

Measures response time and counts Knex `query` events during the same operation.
Use this helper for list endpoints where `maxQueryCount` is part of the budget.

```typescript
const budget = getPerformanceBudget('transactions.cursorPagination')
const result = await measureEndpointPerformance(
  db,
  async () => {
    await request(app).get('/api/transactions?limit=20').expect(200)
  },
  budget,
)

assertPerformance(result, budget.label)
```

#### `assertIndexedPlan(plan, options)`

Parses PostgreSQL `EXPLAIN (FORMAT JSON)` output and fails when a representative
query uses `Seq Scan` unexpectedly or misses one of the configured indexes.

```typescript
const plan = await explainQueryPlan(
  db,
  'SELECT * FROM transactions WHERE type = ? ORDER BY stellar_timestamp DESC LIMIT 20',
  ['deposit'],
)

assertIndexedPlan(plan, {
  expectedIndexes: getPerformanceBudget('transactions.combinedSortFilter').expectedIndexes,
})
```

#### `seedLargeDataset(db, tableName, count, recordFactory)`

Efficiently seeds large datasets using batch inserts.

```typescript
await seedLargeDataset(
  db,
  'vaults',
  1000,
  (index) => generateTestVault(index, userId)
)
```

#### `generateTest*` Functions

Factory functions for creating realistic test data:
- `generateTestUser(index)`
- `generateTestVault(index, userId)`
- `generateTestTransaction(index, userId, vaultId)`

#### `cleanupPerfTestData(db)`

Removes all performance test data from the database.

```typescript
await cleanupPerfTestData(db)
```

#### `assertPerformance(result, testName)`

Throws an error if performance thresholds are violated.

```typescript
assertPerformance(result, 'vaults_list_no_pagination')
```

#### `logPerformanceMetrics(testName, result)`

Logs structured performance metrics for monitoring.

```typescript
logPerformanceMetrics('vaults_list_no_pagination', result)
```

### Test Coverage Requirements

All performance helper utilities must maintain **95% test coverage** minimum. This ensures:
- Reliable performance measurements
- Consistent test data generation
- Proper cleanup and error handling

To check coverage for performance helpers:

```bash
npm test -- --coverage --testPathPattern=performanceHelpers
```

## Database Indexes

Performance tests validate that appropriate indexes exist. Current indexes:

### Vaults Table

```sql
CREATE INDEX idx_vaults_creator_id ON vaults(creator_id);
CREATE INDEX idx_vaults_status ON vaults(status);
CREATE INDEX idx_vaults_end_date ON vaults(end_date);
```

### Transactions Table

```sql
CREATE INDEX idx_transactions_user_id ON transactions(user_id);
CREATE INDEX idx_transactions_vault_id ON transactions(vault_id);
CREATE INDEX idx_transactions_stellar_timestamp ON transactions(stellar_timestamp);
CREATE INDEX idx_transactions_type ON transactions(type);
CREATE INDEX idx_transactions_cursor ON transactions(stellar_timestamp, id);
```

### Validating Indexes

To verify indexes are being used, check query plans:

```sql
EXPLAIN ANALYZE 
SELECT * FROM vaults 
WHERE creator_id = 'user-123' 
ORDER BY created_at DESC 
LIMIT 20;
```

Look for:
- ✅ `Index Scan` or `Index Only Scan`
- ❌ `Seq Scan` (full table scan - indicates missing index)

## Interpreting Results

### Successful Test Output

```
✓ Vaults list (no pagination): 245ms
✓ Vaults list (with pagination): 198ms
✓ Vaults list (with sorting): 267ms
```

### Failed Test Output

```
Performance test "vaults_list_no_pagination" failed: 
Response time 3456ms exceeded threshold 2000ms. 
Response time: 3456ms
```

### Performance Metrics Log

Tests emit structured JSON logs for monitoring:

```json
{
  "level": "info",
  "event": "performance.smoke_test",
  "test": "vaults_list_no_pagination",
  "responseTime": 245,
  "queryCount": 3,
  "passed": true,
  "violations": [],
  "timestamp": "2026-04-25T10:30:00.000Z"
}
```

## Troubleshooting

### Tests Timing Out

**Symptom**: Tests exceed Jest timeout (default 5s)

**Solutions**:
1. Increase timeout for seeding operations (already set to 60-120s)
2. Reduce dataset size for local development
3. Check database connection performance

### Flaky Tests

**Symptom**: Tests pass/fail inconsistently

**Solutions**:
1. Increase thresholds slightly (10-20%)
2. Run with `--maxWorkers=1` to avoid resource contention
3. Check for background processes affecting performance
4. Verify database is not under load from other tests

### Missing Indexes Detected

**Symptom**: Tests fail with high response times

**Solutions**:
1. Run `EXPLAIN ANALYZE` on failing queries
2. Add appropriate indexes to migrations
3. Update `docs/performance-testing.md` with new indexes
4. Re-run tests to validate improvement

### N+1 Query Problems

**Symptom**: Query count exceeds threshold

**Solutions**:
1. Enable query logging: `DEBUG=knex:query npm test`
2. Identify repeated queries
3. Use eager loading or joins to fetch related data
4. Add query count assertions to tests

## Query Plan Regression Benchmarks

> **Note:** No standalone query-plan regression test file currently exists under `src/tests/performance/` (only `src/tests/performance/endpointBudgets.perf.test.ts` is present). The section below documents the intended EXPLAIN-based benchmark design against a bounded seeded dataset:

| Dataset | Size |
| --- | ---: |
| Vaults | 240 rows in one organization |
| Milestones | 240 rows, one per seeded vault |
| Validations | 240 rows, one per seeded milestone |
| Transactions | 960 rows split across two users |
| Analytics summary | 1 row |

The EXPLAIN assertions run inside a transaction with `SET LOCAL enable_seqscan = off`.
This keeps the test focused on missing-index regressions: with the documented seed
size PostgreSQL may prefer a sequential scan for cost reasons, but if an expected
index is dropped or a predicate stops matching it, the plan will fail because no
indexed path appears.

Plan expectations:

| Hot query | Required index path | Sequential scan allowed |
| --- | --- | --- |
| Vault list by tenant organization | `idx_vaults_organization_id` | No |
| Transaction cursor page by user/timestamp | `idx_transactions_stellar_timestamp` | No |
| Analytics summary by singleton id | `analytics_vault_summary_pkey` | No |

The same test captures Knex `query` events for representative list shapes.
Thresholds are intentionally tied to query shape rather than latency:

| List shape | Page sizes compared | Expected query count |
| --- | --- | ---: |
| Vaults plus nested milestones and validations | 10 vs 80 vaults | 3 |
| Transactions cursor list with count plus page fetch | 10 vs 80 transactions | 2 |

Any increase in query count as page size grows is treated as an N+1 regression.

## Adding New Performance Tests

### 1. Create Test File

```typescript
// src/tests/performance/newEndpoint.perf.test.ts
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals'
import request from 'supertest'
import { app } from '../../app.js'
import { db } from '../../db/index.js'
import {
  measurePerformance,
  assertPerformance,
  logPerformanceMetrics
} from '../helpers/performanceHelpers.js'

describe('GET /api/new-endpoint - Performance Smoke Tests', () => {
  const thresholds = {
    maxResponseTime: 2000,
    maxQueryCount: 10
  }

  beforeAll(async () => {
    // Seed test data
  })

  afterAll(async () => {
    // Cleanup
    await db.destroy()
  })

  it('should respond within performance thresholds', async () => {
    const result = await measurePerformance(
      async () => {
        await request(app).get('/api/new-endpoint').expect(200)
      },
      thresholds
    )
    
    logPerformanceMetrics('new_endpoint', result)
    assertPerformance(result, 'new_endpoint')
  })
})
```

### 2. Update Documentation

Add the new endpoint to this document:
- Test coverage section
- Threshold table
- Index requirements (if applicable)

### 3. Validate Coverage

Ensure helper utilities maintain 95% coverage:

```bash
npm test -- --coverage --testPathPattern=performance
```

## CI Integration

### GitHub Actions Example

```yaml
name: Performance Tests

on: [push, pull_request]

jobs:
  performance:
    runs-on: ubuntu-latest
    
    services:
      postgres:
        image: postgres:14
        env:
          POSTGRES_PASSWORD: postgres
        options: >-
          --health-cmd pg_isready
          --health-interval 10s
          --health-timeout 5s
          --health-retries 5
    
    steps:
      - uses: actions/checkout@v3
      
      - name: Setup Node.js
        uses: actions/setup-node@v3
        with:
          node-version: '18'
      
      - name: Install dependencies
        run: npm ci
      
      - name: Run migrations
        run: npm run migrate:latest
        env:
          DATABASE_URL: postgresql://postgres:postgres@localhost:5432/disciplr_test
      
      - name: Run performance tests
        run: npm test -- --testPathPattern=performance --maxWorkers=1
        env:
          DATABASE_URL: postgresql://postgres:postgres@localhost:5432/disciplr_test
      
      - name: Upload performance metrics
        if: always()
        uses: actions/upload-artifact@v3
        with:
          name: performance-metrics
          path: performance-metrics.json
```

### Separate CI Job (Optional)

For faster feedback, run performance tests in a separate job:

```yaml
jobs:
  unit-tests:
    # Fast unit tests
    
  performance-tests:
    needs: unit-tests
    # Slower performance tests
```

## Monitoring and Alerting

### Metrics to Track

1. **Response Time Trends**: Track p50, p95, p99 over time
2. **Query Count**: Monitor for increases indicating N+1 problems
3. **Test Failure Rate**: Alert on consistent failures
4. **Dataset Size Impact**: Validate O(1) or O(log n) scaling

### Setting Up Monitoring

If using a monitoring service (Datadog, New Relic, etc.):

1. Parse structured JSON logs from tests
2. Create dashboards for response time trends
3. Set up alerts for threshold violations
4. Track performance across deployments

### Example Alert Rules

- **Warning**: Response time > 80% of threshold for 3 consecutive runs
- **Critical**: Response time > threshold or test failure
- **Info**: Response time increased > 20% compared to previous week

## Best Practices

### DO

✅ Use realistic data volumes (1k-10k records)
✅ Set conservative thresholds to avoid flakiness
✅ Clean up test data after each run
✅ Log structured metrics for monitoring
✅ Run with `--maxWorkers=1` in CI
✅ Document threshold changes with rationale
✅ Validate indexes with EXPLAIN ANALYZE

### DON'T

❌ Set overly tight thresholds that cause flakiness
❌ Test with unrealistic data volumes (too small or too large)
❌ Rely on external services (use mocks)
❌ Expose sensitive data in test logs
❌ Skip cleanup (causes test pollution)
❌ Ignore consistent failures (investigate root cause)

## Security Considerations

### Data Privacy

- Performance tests use synthetic data only
- No real user data is used
- Test data is clearly marked with prefixes (`perf-test-`, `vault-perf-`)
- All test data is cleaned up after execution

### Access Control

- Tests use test-specific API keys and user accounts
- API keys are created and destroyed within test lifecycle
- No production credentials are used

### Resource Limits

- Dataset sizes are bounded to prevent resource exhaustion
- Timeouts prevent runaway tests
- Cleanup ensures no data accumulation

## Future Improvements

### Planned Enhancements

1. **Query Count Tracking**: Implement actual query counting via Knex hooks
2. **Percentile Metrics**: Track p50, p95, p99 response times
3. **Regression Detection**: Automatically compare against baseline
4. **Visual Reports**: Generate HTML reports with charts
5. **Load Testing**: Add sustained load tests for production readiness

### Contributing

When adding performance tests:

1. Follow existing patterns in `src/tests/performance/`
2. Maintain 95% coverage for helper utilities
3. Document thresholds and rationale
4. Add indexes if needed
5. Update this documentation

## References

- [Jest Documentation](https://jestjs.io/docs/getting-started)
- [Supertest Documentation](https://github.com/visionmedia/supertest)
- [PostgreSQL EXPLAIN](https://www.postgresql.org/docs/current/sql-explain.html)
- [Database Indexing Best Practices](https://use-the-index-luke.com/)

## Cache Read Benchmark

> **Note:** No standalone cache-read performance benchmark currently exists under `src/tests/performance/` (cache unit tests live in `src/tests/cache.test.ts`). The section below documents the target budgets for the cache-aside
layer that fronts hot vault and analytics reads. It uses the in-memory LRU
cache (no Redis) for fully deterministic measurement. See [cache architecture
and invalidation patterns](cache.md) for background on the namespacing
conventions exercised here.

### Budget constants

| Metric | Budget |
| --- | ---: |
| Hit ratio floor (after warm-up) | ≥ 95 % |
| p95 in-memory hit latency | < 5 ms |

### What is covered

| Scenario | Assertion |
| --- | --- |
| Cold-cache miss path | Loader called exactly once; elapsed time includes loader overhead |
| Warm-cache hit path | Loader never called after warm-up; returned value identical to cold read |
| Hit ratio | ≥ 95 % of 100 reads served from cache after one warm-up miss |
| Vault read: DB query count | `AnalyticsBatchLoader` issues exactly 2 queries (vault batch + milestone batch) on cold read |
| Vault read: warm cache | `getOrSet` wrapping `getOrgAnalyticsBatched` issues 0 loader calls after warm-up |
| Analytics read: warm cache | `getOrSet` wrapping the analytics loader issues 0 loader calls after warm-up |
| p95 latency budget | p95 of 100 in-memory hits < 5 ms for both analytics and vault paths |
| Latency advantage | Cache-hit p95 measurably lower than a 20 ms simulated cold-loader latency |
| Cache-bypass regression | Loader call count stays at 1 as read volume grows (10 → 25 → 50 → 100 reads) |
| Multi-tenant isolation | Warming org-A cache does not serve org-B; each org gets exactly one miss |

### Running the cache benchmark

```bash
npm run test:perf -- --testPathPattern=cacheReads
```

Single-worker mode (required for latency accuracy):

```bash
npm run test:perf -- --testPathPattern=cacheReads --maxWorkers=1
```

### Threshold tuning

The two budget constants live at the top of the test file:

```typescript
const HIT_RATIO_FLOOR    = 0.95  // raise if cache TTLs shorten significantly
const HIT_LATENCY_P95_MS = 5     // raise only on constrained CI hardware
```

Latency thresholds are intentionally conservative (5 ms for a Map lookup)
so that a regression that accidentally calls an async loader on every read
is caught immediately — a genuine in-memory hit completes in < 1 ms in
practice.

## Changelog

### 2026-06-28
- Added cache hit-ratio and read-latency benchmark (`cacheReads.perf.test.ts`)
- Documented cache benchmark budgets and coverage in this file
- Linked cache architecture doc from benchmark section

### 2026-04-25
- Initial performance testing infrastructure
- Added smoke tests for vaults, transactions, and analytics endpoints
- Documented thresholds and best practices
- Implemented helper utilities with 95% coverage requirement


## Issue #754: Database Index and Query-Plan Audit for Hot Org-Scoped List Endpoints

**Audit Date**: July 27, 2026  
**Migration**: `db/migrations/20260727123000_add_org_scoped_list_indexes.cjs`  
**Test Status**: No standalone org-list query-plan test file currently exists under `src/tests/performance/`

### Audit Scope

The audit examined hot org-scoped list endpoints to ensure every paginated query uses a covering composite index, preventing sequential scans as data grows.

### Tables and Indexes Added

#### 1. **audit_logs**
- **Existing Index**: `idx_audit_logs_organization_created` (created_at DESC only)
- **New Index**: `idx_audit_logs_org_created_id` (organization_id, created_at, id)
- **Covered Queries**:
  - `listAuditLogs()` - WHERE organization_id = ? ORDER BY created_at DESC
  - `lookupPreviousAuditLogHash()` - WHERE organization_id = ? ORDER BY created_at DESC, id DESC LIMIT 1
  - `verifyAuditLogChain()` - WHERE organization_id = ? ORDER BY created_at ASC, id ASC
  - `exportAuditLogsForOrganization()` - WHERE organization_id = ? ORDER BY created_at ASC, id ASC

#### 2. **webhook_subscribers**
- **Previous Index**: None for composite org-scoped queries
- **New Index**: `idx_webhook_subscribers_org_active_created` (organization_id, active, created_at)
- **Covered Queries**:
  - `findByOrg()` - WHERE organization_id = ? AND active = true ORDER BY created_at ASC
  - `findByEvent()` - Same base filter + JSONB containment on events

#### 3. **vaults** ⭐ **CRITICAL ADDITION**
- **Existing Index**: `idx_vaults_organization_id` (single column only)
- **New Index**: `idx_vaults_org_deleted_created_id_desc` (organization_id, deleted_at, created_at DESC, id DESC)
- **Covered Queries**:
  - `listOrgVaults()` - WHERE organization_id = ? AND deleted_at IS NULL ORDER BY created_at DESC, id DESC
  - **Cursor Pagination**: Supports keyset pagination with `(created_at, id) < (?, ?)` conditions

#### 4. **notifications**
- **Existing Index**: `idx_notifications_user_archived_created_id` (covers archived_at filter)
- **New Index**: `idx_notifications_user_created_id` (user_id, created_at, id)
- **Note**: This table is user-scoped, not org-scoped. The issue listing was updated to reflect this.

#### 5. **transactions** ⚠️ **DEFERRED**
- **Current State**: No organization_id column exists in transactions table
- **Existing Indexes**: 
  - `idx_transactions_stellar_timestamp`
  - `idx_transactions_type_created_at`
  - `idx_transactions_user_vault_type_created`
- **Action**: If future work adds org-scoped transaction queries, an index on `(organization_id, created_at DESC, id DESC)` would be needed.

### EXPLAIN-Based Regression Test

> **Note:** No standalone org-list query-plan regression test file currently exists under `src/tests/performance/`. The intended verification criteria are:
1. **No Sequential Scans**: Each hot query uses an index scan, not seq scan
2. **Large Dataset**: 6,000 rows per table with skewed distribution (1:50 ratio)
3. **Multiple Query Patterns**: Tests both ASC and DESC ordering
4. **Cursor Pagination**: Validates keyset pagination for vaults
5. **Rollback Verification**: Ensures indexes can be cleanly removed

**Test Coverage**:
- ✅ audit_logs: Organization-scoped lookups with DESC/ASC ordering
- ✅ webhook_subscribers: Active org subscribers sorted by created_at
- ✅ vaults: Org-scoped vault listing with cursor pagination
- ✅ notifications: User-scoped notification listing
- ✅ Rollback: All four indexes can be cleanly removed and restored

### Migration Details

**File**: `db/migrations/20260727123000_add_org_scoped_list_indexes.cjs`

The migration:
1. Uses `CREATE INDEX IF NOT EXISTS` for idempotency
2. Creates composite indexes matching actual query patterns
3. Includes DESC ordering where queries use DESC sorting
4. Handles NULL values (organization_id may be NULL for system actions)
5. Provides complete `down()` function for rollback

### Performance Impact

#### Expected Improvements:

1. **Vaults List Endpoint**:
   - Before: Single column index `organization_id` only, requires sort on 2 columns
   - After: Composite index `(organization_id, deleted_at, created_at DESC, id DESC)` covers WHERE, ORDER BY, and LIMIT

2. **Audit Logs**:
   - Before: Index on `(organization_id, created_at DESC)` only, missing id for tie-breaking
   - After: Composite index `(organization_id, created_at, id)` covers all ASC/DESC patterns

3. **Webhook Subscribers**:
   - Before: No composite index for active org subscribers
   - After: Index `(organization_id, active, created_at)` covers base filter and sort

#### Query Plan Verification:

Check index usage manually:
```sql
-- For vaults
EXPLAIN (ANALYZE, BUFFERS) 
SELECT * FROM vaults 
WHERE organization_id = 'org-uuid' 
  AND deleted_at IS NULL
ORDER BY created_at DESC, id DESC 
LIMIT 20;

-- Look for: Index Scan using idx_vaults_org_deleted_created_id_desc
-- Not: Seq Scan on vaults
```

### Monitoring Recommendations

1. **Query Performance**: Monitor `pg_stat_user_indexes` for index usage
2. **Scan Types**: Alert on sequential scans on large tables
3. **Index Size**: Track growth of composite indexes
4. **Query Latency**: Compare before/after response times for org-scoped lists

### Future Considerations

1. **Transactions Table**: If org-scoping is added, create `(organization_id, created_at DESC, id DESC)` index
2. **Partial Indexes**: Consider `WHERE deleted_at IS NULL` for vaults if deletion rate is low
3. **Index-only Scans**: Ensure SELECT clauses are covered by indexes where possible
4. **Regular Audits**: Schedule quarterly index audits for new endpoints

### Rollback Safety

The migration is fully reversible:
- `down()` function removes all four indexes
- Uses `DROP INDEX IF EXISTS` for safety
- No data loss (indexes only)

### Test Data Requirements

The EXPLAIN test requires:
- **Large enough dataset**: 6,000+ rows to make index scans cheaper than seq scans
- **Skewed distribution**: 1:50 ratio to simulate realistic org/user distributions
- **Realistic timestamps**: Spread created_at values to simulate real data
- **Cleanup**: All test data removed after tests complete

This audit ensures that as the system grows, org-scoped list endpoints will maintain predictable performance without degrading to sequential scans.