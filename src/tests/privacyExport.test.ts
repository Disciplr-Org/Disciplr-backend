import { jest, describe, it, expect, beforeEach } from '@jest/globals'
import type { Request, Response, NextFunction } from 'express'

// ─── Mocks ────────────────────────────────────────────────────────────────────

const mockAuthenticate = jest.fn<any>()
const mockUtcNow = jest.fn<any>().mockReturnValue('2025-01-01T00:00:00Z')
const mockCreateAuditLog = jest.fn<any>()
const mockVaultFindMany = jest.fn<any>()
const mockVaultDeleteMany = jest.fn<any>()
const mockNotificationFindMany = jest.fn<any>()
const mockUserFindUnique = jest.fn<any>()
const mockGetUserPreferences = jest.fn<any>()

type TableRows = Record<string, any[]>

const dbState: TableRows = {
  users: [],
  memberships: [],
  org_notification_preferences: [],
  org_invitations: [],
  api_keys: [],
  sessions: [],
  audit_logs: [],
}

function makeDbMock(): any {
  const dbMock: any = jest.fn((table: string) => {
    const query: any = {
      _table: table,
      where: jest.fn<any>(() => query),
      whereIn: jest.fn<any>(() => query),
      select: jest.fn<any>(() => query),
      orderBy: jest.fn<any>(() => query),
      limit: jest.fn<any>(() => query),
      first: jest.fn<any>(() => Promise.resolve(dbState[table]?.[0] ?? null)),
      then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve(dbState[table] ?? []).then(resolve, reject),
    }
    return query
  })
  return dbMock
}

const dbMock = makeDbMock()

jest.unstable_mockModule('../middleware/rateLimiter.js', () => ({
  strictRateLimiter: (_req: Request, _res: Response, next: NextFunction) => next(),
}))

jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticate: mockAuthenticate,
}))

jest.unstable_mockModule('../utils/timestamps.js', () => ({
  utcNow: mockUtcNow,
}))

jest.unstable_mockModule('../lib/audit-logs.js', () => ({
  createAuditLog: mockCreateAuditLog,
}))

jest.unstable_mockModule('../lib/prisma.js', () => ({
  prisma: {
    vault: {
      findMany: mockVaultFindMany,
      deleteMany: mockVaultDeleteMany,
    },
    notification: {
      findMany: mockNotificationFindMany,
    },
    user: {
      findUnique: mockUserFindUnique,
    },
  },
}))

jest.unstable_mockModule('../db/index.js', () => ({
  default: dbMock,
}))

jest.unstable_mockModule('../services/userNotificationPreferences.service.js', () => ({
  getUserPreferences: mockGetUserPreferences,
}))

const { privacyRouter, privacyAbuseMonitor } = await import('../routes/privacy.js')
const { collectPersonalData } = await import('../services/privacyExport.js')

import request from 'supertest'
import express from 'express'
import { errorHandler } from '../middleware/errorHandler.js'
import { notFound } from '../middleware/notFound.js'

// ─── Helpers ───────────────────────────────────────────────────────────────────

function buildApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/privacy', privacyRouter)
  app.use(notFound)
  app.use(errorHandler)
  return app
}

function setAuthUser(userId: string, role = 'USER') {
  mockAuthenticate.mockImplementation((req: Request, _res: Response, next: NextFunction) => {
    req.user = { userId, role } as any
    next()
  })
}

function resetDbState() {
  for (const key of Object.keys(dbState)) {
    dbState[key] = []
  }
}

// ─── Tests ─────────────────────────────────────────────────────────────────────

describe('Privacy export – personal data sections', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    privacyAbuseMonitor.reset()
    resetDbState()
    setAuthUser('user-1')
    mockUtcNow.mockReturnValue('2025-01-01T00:00:00Z')
    mockVaultFindMany.mockResolvedValue([])
    mockNotificationFindMany.mockResolvedValue([])
    mockUserFindUnique.mockResolvedValue({ email: 'user@example.com' })
    mockGetUserPreferences.mockResolvedValue({
      id: null,
      user_id: 'user-1',
      timezone: 'UTC',
      quiet_hours_enabled: false,
      quiet_hours_start: '22:00',
      quiet_hours_end: '08:00',
      created_at: '2025-01-01T00:00:00Z',
      updated_at: '2025-01-01T00:00:00Z',
    })
  })

  it('includes all required section keys', async () => {
    const result = await collectPersonalData('user-1')

    expect(result).toEqual(
      expect.objectContaining({
        vaults: expect.any(Array),
        notifications: expect.any(Array),
        notificationPreferences: expect.objectContaining({
          user: expect.any(Object),
          organizations: expect.any(Array),
        }),
        memberships: expect.any(Array),
        invitations: expect.any(Array),
        apiKeys: expect.any(Array),
        sessions: expect.any(Array),
        auditEvents: expect.any(Array),
      }),
    )
  })

  it('returns API key metadata without key hashes', async () => {
    dbState.api_keys = [
      {
        id: 'key-1',
        label: 'CI key',
        scopes: ['read:vaults'],
        created_at: '2025-01-01T00:00:00Z',
        last_used_at: '2025-01-02T00:00:00Z',
        key_hash: 'secret-hash',
        keyHash: 'secret-hash',
      },
    ]

    const result = await collectPersonalData('user-1')

    expect(result.apiKeys).toHaveLength(1)
    expect(result.apiKeys[0]).not.toHaveProperty('key_hash')
    expect(result.apiKeys[0]).not.toHaveProperty('keyHash')
    expect(result.apiKeys[0]).toMatchObject({
      id: 'key-1',
      label: 'CI key',
      scopes: ['read:vaults'],
      createdAt: '2025-01-01T00:00:00Z',
      lastUsedAt: '2025-01-02T00:00:00Z',
    })
  })

  it('returns sessions without the jti', async () => {
    dbState.sessions = [
      {
        id: 'session-1',
        jti: 'secret-jti',
        created_at: '2025-01-01T00:00:00Z',
        expires_at: '2025-01-02T00:00:00Z',
        revoked_at: null,
      },
    ]

    const result = await collectPersonalData('user-1')

    expect(result.sessions).toHaveLength(1)
    expect(result.sessions[0]).not.toHaveProperty('jti')
    expect(result.sessions[0]).toMatchObject({
      expiresAt: '2025-01-02T00:00:00Z',
      revokedAt: null,
    })
  })

  it('caps each section at 1,000 rows and sets truncated: true', async () => {
    dbState.api_keys = Array.from({ length: 1001 }, (_, index) => ({
      id: `key-${index}`,
      label: `Key ${index}`,
      scopes: [],
      created_at: '2025-01-01T00:00:00Z',
      last_used_at: null,
      expires_at: null,
    }))

    const result = await collectPersonalData('user-1')

    expect(result.apiKeys).toHaveLength(1000)
    expect(result.truncated).toBe(true)
    expect(result.truncatedSections).toContain('apiKeys')
  })

  it('returns 200 export with all sections and truncated flag over HTTP', async () => {
    dbState.api_keys = Array.from({ length: 1001 }, (_, index) => ({
      id: `key-${index}`,
      label: `Key ${index}`,
      scopes: [],
      created_at: '2025-01-01T00:00:00Z',
      last_used_at: null,
      expires_at: null,
    }))

    const app = buildApp()
    const res = await request(app)
      .get('/api/privacy/export?creator=user-1')
      .expect(200)

    expect(res.body.truncated).toBe(true)
    expect(res.body.data.truncated).toBe(true)
    expect(res.body.data.apiKeys).toHaveLength(1000)
    expect(res.body.data.apiKeys[0]).not.toHaveProperty('key_hash')
    expect(res.body.data.apiKeys[0]).not.toHaveProperty('keyHash')
    for (const section of [
      'notifications',
      'notificationPreferences',
      'memberships',
      'invitations',
      'apiKeys',
      'sessions',
      'auditEvents',
    ]) {
      expect(res.body.data).toHaveProperty(section)
    }
  })

  it('returns the same enumeration-safe 404 for a non-owner', async () => {
    setAuthUser('user-1')
    const app = buildApp()
    const res = await request(app)
      .get('/api/privacy/export?creator=someone-else')
      .expect(404)

    expect(res.body).toEqual({
      error: { code: 'NOT_FOUND', message: 'Creator not found' },
    })
    expect(mockVaultFindMany).not.toHaveBeenCalled()
    expect(mockNotificationFindMany).not.toHaveBeenCalled()
    expect(dbMock).not.toHaveBeenCalled()
  })
})
