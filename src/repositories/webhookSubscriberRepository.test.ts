import { describe, it, expect, jest, beforeAll, afterAll, beforeEach } from '@jest/globals'
import knex, { type Knex } from 'knex'
import { randomUUID } from 'node:crypto'
import { initEnv } from '../config/env.js'

initEnv({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://test:test@localhost:5432/test',
  DOWNLOAD_SECRET: 'test-download-secret-at-least-16-chars',
  FIELD_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
})

const { WebhookSubscriberRepository } = await import('./webhookSubscriberRepository.js')

function makeRow(events: unknown): Record<string, unknown> {
  return {
    id: 'subscriber-1',
    organization_id: 'org-1',
    url: 'https://hooks.example.test/webhook',
    secret: 'a-valid-secret-key',
    previous_secret: null,
    rotated_at: null,
    events,
    active: true,
    schema_version: 1,
    field_policy: null,
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    updated_at: new Date('2026-01-01T00:00:00.000Z'),
  }
}

function makeDb(row: Record<string, unknown>): Knex {
  const query = {
    where: jest.fn().mockReturnThis(),
    first: jest.fn().mockResolvedValue(row),
  }
  return jest.fn().mockReturnValue(query) as unknown as Knex
}

describe('WebhookSubscriberRepository event decoding', () => {
  it('decodes JSON text returned for the events column', async () => {
    const repo = new WebhookSubscriberRepository(makeDb(makeRow('["vault_created"]')))

    await expect(repo.findById('subscriber-1')).resolves.toMatchObject({
      id: 'subscriber-1',
      events: ['vault_created'],
    })
  })

  it('uses an empty event list for malformed JSON or null values', async () => {
    const malformed = new WebhookSubscriberRepository(makeDb(makeRow('not-json')))
    const missing = new WebhookSubscriberRepository(makeDb(makeRow(null)))

    await expect(malformed.findById('subscriber-1')).resolves.toMatchObject({ events: [] })
    await expect(missing.findById('subscriber-1')).resolves.toMatchObject({ events: [] })
  })
})

const TEST_DB_URL = process.env.TEST_DB_URL || process.env.TEST_DATABASE_URL
const describeWithDb = TEST_DB_URL ? describe : describe.skip

const attemptId = (n: number) => `00000000-0000-4000-a000-${n.toString(16).padStart(12, '0')}`

describeWithDb('WebhookSubscriberRepository.listDeliveryAttempts (DB-backed)', () => {
  let db: Knex | null = null
  let repo: WebhookSubscriberRepository
  let subscriberId: string
  const organizationId = `test-webhook-deliveries-${randomUUID()}`

  const insertAttempt = async (data: {
    id: string
    success?: boolean
    eventType?: string
    attemptedAt: string
    error?: string | null
  }) => {
    await db!('webhook_delivery_attempts').insert({
      id: data.id,
      subscriber_id: subscriberId,
      event_id: `event-${data.id}`,
      event_type: data.eventType ?? 'vault_created',
      status_code: data.success === false ? 503 : 200,
      success: data.success ?? true,
      latency_ms: 25,
      error: data.error ?? null,
      attempt_number: 1,
      attempted_at: new Date(data.attemptedAt),
    })
  }

  beforeAll(async () => {
    if (!TEST_DB_URL) return
    db = knex({ client: 'pg', connection: TEST_DB_URL })
    await db.raw('SELECT 1')
    repo = new WebhookSubscriberRepository(db)
    const [subscriber] = await db('webhook_subscribers')
      .insert({
        organization_id: organizationId,
        url: 'https://hooks.example.test/deliveries',
        secret: 'test-secret',
        events: JSON.stringify([]),
      })
      .returning('id')
    subscriberId = subscriber.id
  })

  beforeEach(async () => {
    if (!db) return
    await db('webhook_delivery_attempts').where({ subscriber_id: subscriberId }).del()
  })

  afterAll(async () => {
    if (!db) return
    await db('webhook_delivery_attempts').where({ subscriber_id: subscriberId }).del()
    await db('webhook_subscribers').where({ id: subscriberId }).del()
    await db.destroy()
  })

  it('orders newest-first and paginates without overlap across pages', async () => {
    const ids = [1, 2, 3, 4, 5].map(attemptId)
    for (let i = 0; i < ids.length; i++) {
      await insertAttempt({
        id: ids[i],
        attemptedAt: `2026-01-01T00:00:0${5 - i}.000Z`,
      })
    }

    const page1 = await repo.listDeliveryAttempts(subscriberId, { limit: 2 })
    expect(page1.hasMore).toBe(true)
    expect(page1.attempts.map((a) => a.id)).toEqual([ids[0], ids[1]])

    const last = page1.attempts[page1.attempts.length - 1]
    const page2 = await repo.listDeliveryAttempts(subscriberId, {
      limit: 2,
      cursor: { attemptedAt: new Date(last.attemptedAt), id: last.id },
    })
    expect(page2.hasMore).toBe(true)
    expect(page2.attempts.map((a) => a.id)).toEqual([ids[2], ids[3]])
    expect(page2.attempts.some((a) => page1.attempts.some((b) => b.id === a.id))).toBe(false)

    const last2 = page2.attempts[page2.attempts.length - 1]
    const page3 = await repo.listDeliveryAttempts(subscriberId, {
      limit: 2,
      cursor: { attemptedAt: new Date(last2.attemptedAt), id: last2.id },
    })
    expect(page3.hasMore).toBe(false)
    expect(page3.attempts.map((a) => a.id)).toEqual([ids[4]])
  })

  it('ties on attempted_at are broken by id DESC', async () => {
    const ids = [11, 12, 13].map(attemptId)
    for (const id of ids) {
      await insertAttempt({ id, attemptedAt: '2026-01-01T00:00:00.000Z' })
    }

    const page1 = await repo.listDeliveryAttempts(subscriberId, { limit: 2 })
    expect(page1.attempts.map((a) => a.id)).toEqual([ids[2], ids[1]])

    const last = page1.attempts[1]
    const page2 = await repo.listDeliveryAttempts(subscriberId, {
      limit: 2,
      cursor: { attemptedAt: new Date(last.attemptedAt), id: last.id },
    })
    expect(page2.attempts.map((a) => a.id)).toEqual([ids[0]])
    expect(page2.hasMore).toBe(false)
  })

  it('filters by success and eventType', async () => {
    await insertAttempt({
      id: attemptId(21),
      success: false,
      eventType: 'vault_failed',
      attemptedAt: '2026-01-01T00:00:03.000Z',
      error: 'HTTP 503',
    })
    await insertAttempt({
      id: attemptId(22),
      success: false,
      eventType: 'vault_created',
      attemptedAt: '2026-01-01T00:00:02.000Z',
    })
    await insertAttempt({
      id: attemptId(23),
      success: true,
      eventType: 'vault_failed',
      attemptedAt: '2026-01-01T00:00:01.000Z',
    })

    const failures = await repo.listDeliveryAttempts(subscriberId, { success: false })
    expect(failures.attempts.map((a) => a.id)).toEqual([attemptId(21), attemptId(22)])
    expect(failures.attempts.every((a) => a.success === false)).toBe(true)

    const failedEvents = await repo.listDeliveryAttempts(subscriberId, {
      success: false,
      eventType: 'vault_failed',
    })
    expect(failedEvents.attempts.map((a) => a.id)).toEqual([attemptId(21)])
  })
})
