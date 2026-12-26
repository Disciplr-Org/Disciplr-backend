import { jest, describe, test, expect, beforeEach } from '@jest/globals'
import type { Request, Response, NextFunction } from 'express'

const mockVaultFindMany = jest.fn<() => Promise<unknown[]>>()
const mockVaultDeleteMany = jest.fn<() => Promise<{ count: number }>>()
const mockCreateAuditLog = jest.fn<() => Promise<{ id: string }>>()
const mockUtcNow = jest.fn<() => string>(() => '2026-04-24T00:00:00.000Z')

jest.unstable_mockModule('../lib/prisma.js', () => ({
  prisma: {
    vault: {
      findMany: mockVaultFindMany,
      deleteMany: mockVaultDeleteMany,
    },
  },
}))

jest.unstable_mockModule('../lib/audit-logs.js', () => ({
  createAuditLog: mockCreateAuditLog,
}))

jest.unstable_mockModule('../utils/timestamps.js', () => ({
  utcNow: mockUtcNow,
}))

jest.unstable_mockModule('../middleware/rateLimiter.js', () => ({
  strictRateLimiter: (_req: Request, _res: Response, next: NextFunction) => next(),
}))

jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticate: (req: Request, res: Response, next: NextFunction) => {
    if (!req.headers.authorization) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    req.user = { userId: 'user-1', role: 'USER' } as Express.Request['user']
    next()
  },
}))

const { privacyRouter, privacyAbuseMonitor } = await import('../routes/privacy.js')
const { default: request } = await import('supertest')
const { default: express } = await import('express')
const { errorHandler } = await import('../middleware/errorHandler.js')

const app = express()
app.use(express.json())
app.use('/api/privacy', privacyRouter)
app.use(errorHandler)

const auth = { Authorization: 'Bearer test-token' }

describe('Privacy API contract tests', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    privacyAbuseMonitor.reset()
    mockUtcNow.mockReturnValue('2026-04-24T00:00:00.000Z')
    mockVaultFindMany.mockResolvedValue([
      {
        id: 'vault-1',
        creatorId: 'user-1',
        creator: { id: 'user-1' },
      },
    ])
    mockVaultDeleteMany.mockResolvedValue({ count: 1 })
    mockCreateAuditLog.mockResolvedValue({ id: 'audit-1' })
  })

  test('requires authentication for export', async () => {
    const res = await request(app)
      .get('/api/privacy/export')
      .query({ creator: 'user-1' })

    expect(res.status).toBe(401)
  })

  test('returns 400 if creator is missing (export)', async () => {
    const res = await request(app)
      .get('/api/privacy/export')
      .set(auth)

    expect(res.status).toBe(400)
  })

  test('returns export data shape for owner', async () => {
    const res = await request(app)
      .get('/api/privacy/export')
      .set(auth)
      .query({ creator: 'user-1' })

    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty('creator', 'user-1')
    expect(res.body).toHaveProperty('exportDate', '2026-04-24T00:00:00.000Z')
    expect(res.body.data).toHaveProperty('vaults')
  })

  test('does not leak PII fields in export response', async () => {
    const res = await request(app)
      .get('/api/privacy/export')
      .set(auth)
      .query({ creator: 'user-1' })

    const bodyText = JSON.stringify(res.body)

    expect(bodyText).not.toContain('user@example.com')
    expect(bodyText).not.toContain('email')
    expect(bodyText).not.toContain('password')
    expect(bodyText).not.toContain('token')
    expect(res.body.data.vaults[0].creator).not.toHaveProperty('email')
  })

  test('returns 404 for non-owner export with body byte-identical to not-found', async () => {
    mockVaultDeleteMany.mockResolvedValueOnce({ count: 0 })

    const notFoundRes = await request(app)
      .delete('/api/privacy/account')
      .set(auth)
      .query({ creator: 'user-1' })

    const nonOwnerExportRes = await request(app)
      .get('/api/privacy/export')
      .set(auth)
      .query({ creator: 'other-user' })

    expect(notFoundRes.status).toBe(404)
    expect(nonOwnerExportRes.status).toBe(404)
    expect(nonOwnerExportRes.text).toBe(notFoundRes.text)
    expect(nonOwnerExportRes.body).toEqual({
      error: { code: 'NOT_FOUND', message: 'Creator not found' },
    })
  })

  test('requires authentication for account deletion', async () => {
    const res = await request(app)
      .delete('/api/privacy/account')
      .query({ creator: 'user-1' })

    expect(res.status).toBe(401)
  })

  test('returns 400 if creator is missing (delete)', async () => {
    const res = await request(app)
      .delete('/api/privacy/account')
      .set(auth)

    expect(res.status).toBe(400)
  })

  test('returns 404 for non-owner deletion with body byte-identical to not-found', async () => {
    mockVaultDeleteMany.mockResolvedValueOnce({ count: 0 })

    const notFoundRes = await request(app)
      .delete('/api/privacy/account')
      .set(auth)
      .query({ creator: 'user-1' })

    const nonOwnerDeleteRes = await request(app)
      .delete('/api/privacy/account')
      .set(auth)
      .query({ creator: 'other-user' })

    expect(notFoundRes.status).toBe(404)
    expect(nonOwnerDeleteRes.status).toBe(404)
    expect(nonOwnerDeleteRes.text).toBe(notFoundRes.text)
    expect(mockCreateAuditLog).not.toHaveBeenCalled()
  })

  test('deletes account data successfully and writes privacy.account_erasure audit log', async () => {
    const res = await request(app)
      .delete('/api/privacy/account')
      .set(auth)
      .query({ creator: 'user-1' })

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      deletedCount: 1,
      status: 'success',
    })
    expect(JSON.stringify(res.body)).not.toContain('user-1 has been deleted')
    expect(mockCreateAuditLog).toHaveBeenCalledWith({
      actor_user_id: 'user-1',
      action: 'privacy.account_erasure',
      target_type: 'creator',
      target_id: 'user-1',
      metadata: { admin: false },
    })
  })
})
