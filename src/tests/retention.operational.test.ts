// Must run before any module that reads DATABASE_URL at load time.
import './helpers/useTestDatabaseUrl.js'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals'
import type { Knex } from 'knex'
import { setupTestDatabase, teardownTestDatabase } from './helpers/testDatabase.js'
import { purgeDeliveryAttempts, purgeProcessedOutbox } from '../services/retention.js'

// Needs a real Postgres (CI provides TEST_DATABASE_URL); skip otherwise.
const hasTestDatabase = Boolean(process.env.TEST_DATABASE_URL)
const describeDb = hasTestDatabase ? describe : describe.skip

const DAY_MS = 24 * 60 * 60 * 1000
const daysAgo = (days: number): Date => new Date(Date.now() - days * DAY_MS)

const SUBSCRIBER_ONE = '11111111-1111-4111-8111-111111111111'
const SUBSCRIBER_TWO = '22222222-2222-4222-8222-222222222222'

let testDb: Knex

const insertOutboxRow = async (overrides: Record<string, unknown>): Promise<void> => {
  await testDb('vault_outbox').insert({
    event_id: 'event-default',
    event_type: 'vault.activated',
    payload: { data: {} },
    processed: false,
    attempts: 0,
    processed_at: null,
    ...overrides,
  })
}

const insertAttempt = async (
  id: string,
  subscriberId: string,
  attemptedAt: Date,
  attemptNumber = 1,
): Promise<void> => {
  await testDb('webhook_delivery_attempts').insert({
    id,
    subscriber_id: subscriberId,
    event_id: `event-${id}`,
    event_type: 'vault.activated',
    status_code: 200,
    success: true,
    latency_ms: 10,
    error: null,
    attempt_number: attemptNumber,
    attempted_at: attemptedAt,
  })
}

beforeAll(async () => {
  if (!hasTestDatabase) return
  testDb = await setupTestDatabase()
})

beforeEach(async () => {
  if (!hasTestDatabase) return
  delete process.env.OUTBOX_RETENTION_MS
  delete process.env.WEBHOOK_ATTEMPT_RETENTION_MS
  await testDb('webhook_delivery_attempts').delete()
  await testDb('webhook_subscribers').delete()
  await testDb('vault_outbox').delete()
})

afterEach(() => {
  delete process.env.OUTBOX_RETENTION_MS
  delete process.env.WEBHOOK_ATTEMPT_RETENTION_MS
})

afterAll(async () => {
  if (testDb) await teardownTestDatabase(testDb)
})

describeDb('operational retention purges', () => {
  it('deletes only old processed outbox rows and batches the deletes', async () => {
    await insertOutboxRow({
      event_id: 'old-processed-1',
      processed: true,
      attempts: 1,
      processed_at: daysAgo(40),
    })
    await insertOutboxRow({
      event_id: 'old-processed-2',
      processed: true,
      attempts: 1,
      processed_at: daysAgo(40),
    })
    await insertOutboxRow({
      event_id: 'old-processed-3',
      processed: true,
      attempts: 1,
      processed_at: daysAgo(40),
    })
    await insertOutboxRow({
      event_id: 'old-unprocessed',
      processed: false,
      attempts: 1,
      processed_at: null,
      created_at: daysAgo(40),
    })
    await insertOutboxRow({
      event_id: 'recent-processed',
      processed: true,
      attempts: 1,
      processed_at: daysAgo(1),
    })
    await insertOutboxRow({
      event_id: 'old-max-attempts',
      processed: true,
      attempts: 5,
      processed_at: daysAgo(40),
    })

    const deleted = await purgeProcessedOutbox({ olderThanMs: 30 * DAY_MS, batchSize: 2 })

    expect(deleted).toBe(3)
    const remaining = await testDb('vault_outbox').orderBy('event_id').pluck('event_id')
    expect(remaining).toEqual(['old-max-attempts', 'old-unprocessed', 'recent-processed'])
  })

  it('deletes old webhook delivery attempts but keeps the latest per subscriber', async () => {
    await testDb('webhook_subscribers').insert([
      {
        id: SUBSCRIBER_ONE,
        organization_id: 'org-1',
        url: 'https://example.test/hook-one',
        secret: 'secret-one',
      },
      {
        id: SUBSCRIBER_TWO,
        organization_id: 'org-1',
        url: 'https://example.test/hook-two',
        secret: 'secret-two',
      },
    ])

    const firstAttempt = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
    const secondAttempt = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
    const latestAttempt = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3'
    const otherSubscriberAttempt = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'

    await insertAttempt(firstAttempt, SUBSCRIBER_ONE, daysAgo(40), 1)
    await insertAttempt(secondAttempt, SUBSCRIBER_ONE, daysAgo(39), 2)
    await insertAttempt(latestAttempt, SUBSCRIBER_ONE, daysAgo(38), 3)
    await insertAttempt(otherSubscriberAttempt, SUBSCRIBER_TWO, daysAgo(40), 1)

    const deleted = await purgeDeliveryAttempts({ olderThanMs: 30 * DAY_MS, batchSize: 1 })

    expect(deleted).toBe(2)
    const remainingIds = await testDb('webhook_delivery_attempts').orderBy('id').pluck('id')
    expect(remainingIds).toEqual([latestAttempt, otherSubscriberAttempt].sort())
  })

  it('reads the retention windows from the environment when options omit them', async () => {
    process.env.OUTBOX_RETENTION_MS = String(DAY_MS)
    process.env.WEBHOOK_ATTEMPT_RETENTION_MS = String(DAY_MS)

    await insertOutboxRow({
      event_id: 'old-processed',
      processed: true,
      attempts: 1,
      processed_at: daysAgo(2),
    })
    await testDb('webhook_subscribers').insert({
      id: SUBSCRIBER_ONE,
      organization_id: 'org-1',
      url: 'https://example.test/hook-one',
      secret: 'secret-one',
    })
    await insertAttempt('cccccccc-cccc-4ccc-8ccc-ccccccccccc1', SUBSCRIBER_ONE, daysAgo(3), 1)
    await insertAttempt('cccccccc-cccc-4ccc-8ccc-ccccccccccc2', SUBSCRIBER_ONE, daysAgo(2), 2)

    const deletedOutbox = await purgeProcessedOutbox({ batchSize: 10 })
    const deletedAttempts = await purgeDeliveryAttempts({ batchSize: 10 })

    expect(deletedOutbox).toBe(1)
    expect(deletedAttempts).toBe(1)
    expect(await testDb('vault_outbox').pluck('event_id')).toEqual([])
    expect(await testDb('webhook_delivery_attempts').pluck('id')).toEqual([
      'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
    ])
  })
})
