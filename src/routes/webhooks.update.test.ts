import express from 'express'
import type { Request, Response, NextFunction } from 'express'
import request from 'supertest'
import { jest, describe, it, expect, beforeEach } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import type { WebhookSubscriber } from '../services/webhooks.js'

jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticate: (req: Request, _res: Response, next: NextFunction) => {
    ;(req as any).user = { userId: 'user-1', role: 'ADMIN' }
    next()
  },
}))

jest.unstable_mockModule('../middleware/orgAuth.js', () => ({
  requireOrgAccess: () => (_req: Request, _res: Response, next: NextFunction) => next(),
}))

const mockCreateAuditLog = jest.fn<any>()

jest.unstable_mockModule('../lib/audit-logs.js', () => ({
  createAuditLog: mockCreateAuditLog,
}))

const mockResolvePublicTarget = jest.fn(async (url: string) => {
  const parsed = new URL(url)
  if (/^(?:localhost|127\.|10\.|192\.168\.|169\.254\.)/i.test(parsed.hostname)) {
    throw new Error('Destination resolves to a non-public address')
  }
  return {
    url: parsed.href,
    hostname: parsed.hostname,
    path: parsed.pathname + parsed.search,
    port: Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)),
    address: '8.8.8.8',
    family: 4,
  }
})

jest.unstable_mockModule('../security/egressGuard.js', () => ({
  EgressBlockedError: class EgressBlockedError extends Error {},
  fetchPinnedTarget: jest.fn(),
  isPrivateOverrideEnabled: () => false,
  resolvePublicTarget: mockResolvePublicTarget,
}))

jest.unstable_mockModule('../db/index.js', () => {
  const db: any = jest.fn(() => ({
    where: () => ({
      select: async () => [],
    }),
  }))
  db.fn = { now: () => new Date() }
  db.raw = jest.fn()
  return { db }
})

const subscribers: WebhookSubscriber[] = []
const mockRemoveBreakerState = jest.fn<any>()
const mockUpdate = jest.fn<any>()

jest.unstable_mockModule('../repositories/webhookSubscriberRepository.js', () => ({
  WebhookSubscriberRepository: jest.fn().mockImplementation(() => ({
    findByOrg: jest.fn(async (orgId: string) =>
      subscribers.filter((s) => s.organizationId === orgId && s.active),
    ),
    findByEvent: jest.fn(async (orgId: string, eventType: string) =>
      subscribers.filter(
        (s) =>
          s.organizationId === orgId &&
          s.active &&
          (s.events.length === 0 || s.events.includes(eventType)),
      ),
    ),
    findById: jest.fn(async (id: string) => subscribers.find((s) => s.id === id) ?? null),
    update: mockUpdate,
    removeBreakerState: mockRemoveBreakerState,
    getBreakerState: jest.fn(async () => null),
    upsertBreakerState: jest.fn(async () => {}),
    tryTransitionToHalfOpen: jest.fn(async () => false),
    getAllBreakerStates: jest.fn(async () => []),
    remove: jest.fn(async () => false),
  })),
}))

const { webhookRouter } = await import('./webhooks.js')
const { errorHandler } = await import('../middleware/errorHandler.js')
const { WebhookSubscriberRepository } = await import('../repositories/webhookSubscriberRepository.js')

const ORG = 'org-1'
const OTHER_ORG = 'org-2'

const makeSub = (overrides: Partial<WebhookSubscriber> = {}): WebhookSubscriber => ({
  id: randomUUID(),
  organizationId: ORG,
  url: 'https://hooks.example.com/cb',
  secret: 'a-valid-secret-key',
  previousSecret: null,
  rotatedAt: null,
  events: ['vault_created'],
  active: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  schemaVersion: 1,
  fieldPolicy: { mode: 'default', fields: [], stripPii: true },
  ...overrides,
})

const app = express()
app.use(express.json())
app.use('/api/webhooks', webhookRouter)
app.use(errorHandler)

let sub: WebhookSubscriber

beforeEach(() => {
  jest.clearAllMocks()
  subscribers.length = 0
  sub = makeSub()
  subscribers.push(sub)

  mockCreateAuditLog.mockResolvedValue({ id: 'audit-1' })
  mockRemoveBreakerState.mockResolvedValue(true)
  mockUpdate.mockImplementation(
    async (
      id: string,
      organizationId: string,
      patch: { url?: string; events?: string[]; active?: boolean },
    ): Promise<WebhookSubscriber | null> => {
      const target = subscribers.find((s) => s.id === id && s.organizationId === organizationId)
      if (!target) return null
      if (patch.url !== undefined) target.url = patch.url
      if (patch.events !== undefined) target.events = [...patch.events]
      if (patch.active !== undefined) target.active = patch.active
      return target
    },
  )
})

describe('PATCH /api/webhooks/:id', () => {
  it('updates events and returns 200 with the same subscription id', async () => {
    const res = await request(app)
      .patch(`/api/webhooks/${sub.id}`)
      .query({ orgId: ORG })
      .send({ events: ['vault_completed'] })

    expect(res.status).toBe(200)
    expect(res.body.subscription.id).toBe(sub.id)
    expect(res.body.subscription.events).toEqual(['vault_completed'])
    expect(sub.events).toEqual(['vault_completed'])

    expect(mockCreateAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'webhook.subscription.updated',
        target_type: 'webhook_subscriber',
        target_id: sub.id,
        metadata: expect.objectContaining({ changedFields: ['events'] }),
      }),
    )
    expect(JSON.stringify(mockCreateAuditLog.mock.calls[0][0])).not.toContain('secret')
  })

  it('deactivates a subscription so findByEvent no longer returns it', async () => {
    const res = await request(app)
      .patch(`/api/webhooks/${sub.id}`)
      .query({ orgId: ORG })
      .send({ active: false })

    expect(res.status).toBe(200)
    expect(res.body.subscription.active).toBe(false)
    expect(sub.active).toBe(false)

    const repo = new WebhookSubscriberRepository({} as any)
    await expect(repo.findByEvent(ORG, 'vault_created')).resolves.toEqual([])
  })

  it('allows an inactive subscriber to have no events', async () => {
    const res = await request(app)
      .patch(`/api/webhooks/${sub.id}`)
      .query({ orgId: ORG })
      .send({ active: false, events: [] })

    expect(res.status).toBe(200)
    expect(res.body.subscription.active).toBe(false)
    expect(res.body.subscription.events).toEqual([])
  })

  it('rejects an active subscriber with no events', async () => {
    const res = await request(app)
      .patch(`/api/webhooks/${sub.id}`)
      .query({ orgId: ORG })
      .send({ active: true, events: [] })

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('VALIDATION_ERROR')
    expect(sub.events).toEqual(['vault_created'])
  })

  it('rejects a private-IP URL with 400', async () => {
    const res = await request(app)
      .patch(`/api/webhooks/${sub.id}`)
      .query({ orgId: ORG })
      .send({ url: 'http://10.0.0.1/hook' })

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('VALIDATION_ERROR')
    expect(sub.url).toBe('https://hooks.example.com/cb')
    expect(mockCreateAuditLog).not.toHaveBeenCalled()
  })

  it('returns 404 for a subscription owned by another org', async () => {
    const other = makeSub({ organizationId: OTHER_ORG })
    subscribers.push(other)

    const res = await request(app)
      .patch(`/api/webhooks/${other.id}`)
      .query({ orgId: ORG })
      .send({ events: ['vault_completed'] })

    expect(res.status).toBe(404)
    expect(res.body.error.code).toBe('NOT_FOUND')
    expect(other.events).toEqual(['vault_created'])
    expect(mockCreateAuditLog).not.toHaveBeenCalled()
  })

  it('rejects unknown body keys with 400', async () => {
    const res = await request(app)
      .patch(`/api/webhooks/${sub.id}`)
      .query({ orgId: ORG })
      .send({ events: ['vault_completed'], secret: 'should-not-be-accepted' })

    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('VALIDATION_ERROR')
    expect(sub.events).toEqual(['vault_created'])
    expect(mockCreateAuditLog).not.toHaveBeenCalled()
  })

  it('resets breaker state when the URL changes', async () => {
    const res = await request(app)
      .patch(`/api/webhooks/${sub.id}`)
      .query({ orgId: ORG })
      .send({ url: 'https://new.example.com/hook' })

    expect(res.status).toBe(200)
    expect(res.body.subscription.url).toBe('https://new.example.com/hook')
    expect(mockRemoveBreakerState).toHaveBeenCalledWith(sub.id)
  })
})
