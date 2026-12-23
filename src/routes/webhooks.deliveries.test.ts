/**
 * Route tests for GET /api/webhooks/:id/deliveries.
 *
 * Auth + org-access middleware and the service layer are mocked; the express
 * router, query parsing, cursor encoding/decoding, redaction and error handler
 * run for real.
 */
import express from 'express'
import type { Request, Response, NextFunction } from 'express'
import request from 'supertest'
import { randomUUID } from 'node:crypto'
import { jest } from '@jest/globals'

let orgAllowed = true

jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticate: (_req: Request, _res: Response, next: NextFunction) => next(),
}))

const { AppError } = await import('../middleware/errorHandler.js')

jest.unstable_mockModule('../middleware/orgAuth.js', () => ({
  requireOrgAccess: () => (_req: Request, _res: Response, next: NextFunction) => {
    if (!orgAllowed) {
      next(AppError.forbidden())
      return
    }
    next()
  },
}))

const mockListSubscribers = jest.fn<any>()
const mockListDeliveryAttempts = jest.fn<any>()

jest.unstable_mockModule('../services/webhooks.js', () => ({
  addSubscriber: jest.fn(),
  listSubscribers: mockListSubscribers,
  listDeliveryAttempts: mockListDeliveryAttempts,
  removeSubscriberForOrg: jest.fn(),
  rotateSubscriberSecret: jest.fn(),
  isUrlAllowed: jest.fn(),
  isUrlAllowedForOrg: jest.fn().mockResolvedValue({ allowed: true }),
  KNOWN_EVENT_TYPES: new Set([
    'vault_created',
    'vault_completed',
    'vault_failed',
    'vault_cancelled',
    'milestone_created',
    'milestone_validated',
    'settlement_summary',
  ]),
}))

const { webhookRouter } = await import('../routes/webhooks.js')
const { errorHandler } = await import('../middleware/errorHandler.js')

const ORG = 'org-1'
const SUB_ID = randomUUID()

const makeSub = (overrides: Record<string, unknown> = {}) => ({
  id: SUB_ID,
  url: 'https://hooks.example.com/cb',
  secret: 'a-valid-secret-key',
  events: ['vault_created'],
  active: true,
  orgId: ORG,
  createdAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
})

interface DeliveryAttemptFixture {
  id: string
  eventId: string
  eventType: string
  statusCode: number | null
  success: boolean
  latencyMs: number
  error: string | null
  attemptNumber: number
  attemptedAt: string
}

const makeAttempt = (
  id: string,
  overrides: Partial<DeliveryAttemptFixture> = {},
): DeliveryAttemptFixture => ({
  id,
  eventId: `event-${id}`,
  eventType: 'vault_created',
  statusCode: 200,
  success: true,
  latencyMs: 42,
  error: null,
  attemptNumber: 1,
  attemptedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
})

/**
 * In-memory equivalent of the repository query so route-level pagination can
 * be exercised over multiple pages without a database.
 */
const installInMemoryRepo = (dataset: DeliveryAttemptFixture[]) => {
  mockListDeliveryAttempts.mockImplementation(async (_subscriberId: string, opts: {
    limit?: number
    cursor?: { attemptedAt: Date; id: string }
    success?: boolean
    eventType?: string
  }) => {
    const limit = opts.limit ?? 25
    let rows = [...dataset].sort((a, b) => {
      const byTime = new Date(b.attemptedAt).getTime() - new Date(a.attemptedAt).getTime()
      if (byTime !== 0) return byTime
      return a.id < b.id ? 1 : a.id > b.id ? -1 : 0
    })
    if (opts.success !== undefined) {
      rows = rows.filter((a) => a.success === opts.success)
    }
    if (opts.eventType !== undefined) {
      rows = rows.filter((a) => a.eventType === opts.eventType)
    }
    if (opts.cursor) {
      const cursorMs = opts.cursor.attemptedAt.getTime()
      rows = rows.filter((a) => {
        const ms = new Date(a.attemptedAt).getTime()
        return ms < cursorMs || (ms === cursorMs && a.id < opts.cursor!.id)
      })
    }
    return {
      attempts: rows.slice(0, limit),
      hasMore: rows.length > limit,
    }
  })
}

const app = express()
app.use(express.json())
app.use('/api/webhooks', webhookRouter)
app.use(errorHandler)

beforeEach(() => {
  jest.clearAllMocks()
  orgAllowed = true
  mockListSubscribers.mockResolvedValue([makeSub()])
})

describe('GET /:id/deliveries', () => {
  it('paginates with nextCursor and returns no overlap across pages', async () => {
    const dataset = [
      makeAttempt('00000000-0000-4000-a000-000000000001', { attemptedAt: '2026-01-01T00:00:05.000Z' }),
      makeAttempt('00000000-0000-4000-a000-000000000002', { attemptedAt: '2026-01-01T00:00:04.000Z' }),
      makeAttempt('00000000-0000-4000-a000-000000000003', { attemptedAt: '2026-01-01T00:00:03.000Z' }),
      makeAttempt('00000000-0000-4000-a000-000000000004', { attemptedAt: '2026-01-01T00:00:02.000Z' }),
      makeAttempt('00000000-0000-4000-a000-000000000005', { attemptedAt: '2026-01-01T00:00:01.000Z' }),
    ]
    installInMemoryRepo(dataset)

    const first = await request(app)
      .get(`/api/webhooks/${SUB_ID}/deliveries`)
      .query({ orgId: ORG, limit: '2' })

    expect(first.status).toBe(200)
    expect(first.body.deliveries.map((d: any) => d.id)).toEqual([
      dataset[0].id,
      dataset[1].id,
    ])
    expect(typeof first.body.nextCursor).toBe('string')

    const second = await request(app)
      .get(`/api/webhooks/${SUB_ID}/deliveries`)
      .query({ orgId: ORG, limit: '2', cursor: first.body.nextCursor })

    expect(second.status).toBe(200)
    expect(second.body.deliveries.map((d: any) => d.id)).toEqual([
      dataset[2].id,
      dataset[3].id,
    ])
    expect(typeof second.body.nextCursor).toBe('string')

    const third = await request(app)
      .get(`/api/webhooks/${SUB_ID}/deliveries`)
      .query({ orgId: ORG, limit: '2', cursor: second.body.nextCursor })

    expect(third.status).toBe(200)
    expect(third.body.deliveries.map((d: any) => d.id)).toEqual([dataset[4].id])
    expect(third.body.nextCursor).toBeNull()

    const firstPageIds = first.body.deliveries.map((d: any) => d.id)
    const secondPageIds = second.body.deliveries.map((d: any) => d.id)
    expect(firstPageIds.some((id: string) => secondPageIds.includes(id))).toBe(false)
  })

  it('filters with ?success=false and passes the filter to the repository', async () => {
    const ok = makeAttempt('00000000-0000-4000-a000-000000000011', {
      success: true,
      attemptedAt: '2026-01-01T00:00:02.000Z',
    })
    const failed = makeAttempt('00000000-0000-4000-a000-000000000012', {
      success: false,
      statusCode: 503,
      error: 'HTTP 503',
      attemptedAt: '2026-01-01T00:00:01.000Z',
    })
    installInMemoryRepo([ok, failed])

    const res = await request(app)
      .get(`/api/webhooks/${SUB_ID}/deliveries`)
      .query({ orgId: ORG, success: 'false' })

    expect(res.status).toBe(200)
    expect(res.body.deliveries).toHaveLength(1)
    expect(res.body.deliveries[0].id).toBe(failed.id)
    expect(res.body.deliveries[0].success).toBe(false)
    expect(mockListDeliveryAttempts).toHaveBeenCalledWith(
      SUB_ID,
      expect.objectContaining({ success: false, limit: 25 }),
    )
  })

  it('filters by eventType', async () => {
    const created = makeAttempt('00000000-0000-4000-a000-000000000021', {
      eventType: 'vault_created',
    })
    const completed = makeAttempt('00000000-0000-4000-a000-000000000022', {
      eventType: 'vault_completed',
    })
    installInMemoryRepo([created, completed])

    const res = await request(app)
      .get(`/api/webhooks/${SUB_ID}/deliveries`)
      .query({ orgId: ORG, eventType: 'vault_completed' })

    expect(res.status).toBe(200)
    expect(res.body.deliveries.map((d: any) => d.id)).toEqual([completed.id])
  })

  it('returns 404 for a subscriber owned by another org', async () => {
    mockListSubscribers.mockResolvedValue([makeSub({ id: randomUUID(), orgId: 'org-2' })])

    const res = await request(app)
      .get(`/api/webhooks/${SUB_ID}/deliveries`)
      .query({ orgId: ORG })

    expect(res.status).toBe(404)
    expect(res.body.error.code).toBe('NOT_FOUND')
    expect(mockListDeliveryAttempts).not.toHaveBeenCalled()
  })

  it('masks URL credentials and tokens in the error text and truncates to 500 chars', async () => {
    const longTail = 'y'.repeat(600)
    installInMemoryRepo([
      makeAttempt('00000000-0000-4000-a000-000000000031', {
        success: false,
        error: `POST https://user:pass@host/path?token=secret123 failed ${longTail}`,
      }),
    ])

    const res = await request(app)
      .get(`/api/webhooks/${SUB_ID}/deliveries`)
      .query({ orgId: ORG })

    expect(res.status).toBe(200)
    const errorText = res.body.deliveries[0].error as string
    expect(errorText).not.toContain('user:pass')
    expect(errorText).not.toContain('secret123')
    expect(errorText).toContain('[REDACTED]')
    expect(errorText.length).toBeLessThanOrEqual(500)
  })

  it('does not expose internal subscriber or organization ids', async () => {
    installInMemoryRepo([makeAttempt('00000000-0000-4000-a000-000000000041')])

    const res = await request(app)
      .get(`/api/webhooks/${SUB_ID}/deliveries`)
      .query({ orgId: ORG })

    expect(res.status).toBe(200)
    expect(res.body.deliveries[0]).toEqual({
      id: '00000000-0000-4000-a000-000000000041',
      eventId: 'event-00000000-0000-4000-a000-000000000041',
      eventType: 'vault_created',
      statusCode: 200,
      success: true,
      latencyMs: 42,
      error: null,
      attemptNumber: 1,
      attemptedAt: '2026-01-01T00:00:00.000Z',
    })
  })

  it('rejects invalid pagination and filter params with 400', async () => {
    const cases = [
      { limit: '0' },
      { limit: '101' },
      { limit: 'abc' },
      { cursor: 'not-a-valid-cursor' },
      { success: 'yes' },
      { eventType: '' },
    ]

    for (const query of cases) {
      const res = await request(app)
        .get(`/api/webhooks/${SUB_ID}/deliveries`)
        .query({ orgId: ORG, ...query })
      expect(res.status).toBe(400)
    }
    expect(mockListDeliveryAttempts).not.toHaveBeenCalled()
  })

  it('rejects a malformed subscriber id and missing orgId', async () => {
    const badId = await request(app)
      .get('/api/webhooks/not-a-uuid/deliveries')
      .query({ orgId: ORG })
    expect(badId.status).toBe(400)

    const noOrg = await request(app).get(`/api/webhooks/${SUB_ID}/deliveries`)
    expect(noOrg.status).toBe(400)
  })
})
