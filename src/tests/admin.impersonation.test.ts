/**
 * Issue #2020 – Admin impersonation tokens: session jti alignment,
 * expiry config, and admin/self target guards.
 */

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import type { Request, Response, NextFunction } from 'express'
import express from 'express'
import request from 'supertest'
import jwt from 'jsonwebtoken'

// ── Env setup (before any module import) ─────────────────────────────────────
const TEST_SECRET = 'test-impersonation-secret-at-least-32-chars!!'
process.env.JWT_SECRET = TEST_SECRET
process.env.JWT_ACCESS_SECRET = TEST_SECRET
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-at-least-32-chars!!'
process.env.DOWNLOAD_SECRET ??= 'test-download-secret-at-least-16-chars'
process.env.NODE_ENV ??= 'test'

// ── In-memory session store for realistic record / validate / revoke ─────────
interface StoredSession {
  userId: string
  jti: string
  expiresAt: Date
  revokedAt: Date | null
}

const sessions = new Map<string, StoredSession>()

const mockRecordSession = jest.fn(async (userId: string, jti: string, expiresAt: Date) => {
  sessions.set(jti, { userId, jti, expiresAt, revokedAt: null })
})

const mockValidateSession = jest.fn(async (jti: string) => {
  const s = sessions.get(jti)
  if (!s) return false
  if (s.revokedAt !== null) return false
  if (s.expiresAt.getTime() <= Date.now()) return false
  return true
})

const mockForceRevokeUserSessions = jest.fn(async (userId: string) => {
  const now = new Date()
  for (const s of sessions.values()) {
    if (s.userId === userId && s.revokedAt === null) {
      s.revokedAt = now
    }
  }
})

// ── Other mocks ──────────────────────────────────────────────────────────────
const mockPrismaUserFindUnique = jest.fn<any>()
const mockCreateAuditLog = jest.fn<any>().mockResolvedValue({ id: 'audit-1', created_at: new Date().toISOString() })

jest.unstable_mockModule('../services/session.js', () => ({
  recordSession: mockRecordSession,
  validateSession: mockValidateSession,
  revokeSession: jest.fn<any>().mockResolvedValue(undefined),
  revokeAllUserSessions: mockForceRevokeUserSessions,
  forceRevokeUserSessions: mockForceRevokeUserSessions,
}))

jest.unstable_mockModule('../lib/prismaScope.js', () => ({
  getPrisma: () => ({
    user: {
      findUnique: mockPrismaUserFindUnique,
    },
  }),
  prismaStorage: { getStore: () => undefined },
}))

jest.unstable_mockModule('../lib/audit-logs.js', () => ({
  createAuditLog: mockCreateAuditLog,
  exportAuditLogsForOrganization: jest.fn(),
  getAuditLogById: jest.fn(),
  listAuditLogs: jest.fn(),
  verifyAuditLogChain: jest.fn(),
}))

jest.unstable_mockModule('../middleware/stepUp.js', () => ({
  requireStepUp: () => (_req: Request, _res: Response, next: NextFunction) => next(),
}))

jest.unstable_mockModule('../middleware/confirmationToken.js', () => ({
  requireConfirmationToken: () => (_req: Request, _res: Response, next: NextFunction) => next(),
  issueConfirmationToken: jest.fn(),
  approveConfirmationToken: jest.fn(),
  VALID_DESTRUCTIVE_ACTIONS: new Set(),
}))

jest.unstable_mockModule('../middleware/rateLimiter.js', () => ({
  metricsRateLimiter: (_req: Request, _res: Response, next: NextFunction) => next(),
}))

jest.unstable_mockModule('../middleware/queryParser.js', () => ({
  queryParser: () => (_req: Request, _res: Response, next: NextFunction) => next(),
}))

jest.unstable_mockModule('../db/index.js', () => ({
  pool: null,
  default: jest.fn(),
}))

jest.unstable_mockModule('../db/knex.js', () => ({
  db: jest.fn(),
}))

// ── Dynamic imports (after mocks) ────────────────────────────────────────────
const { adminRouter } = await import('../routes/admin.js')
const { authenticate } = await import('../middleware/auth.js')
const {
  generateAccessToken,
  generateImpersonationToken,
  verifyAccessToken,
  parseExpiresInToMs,
} = await import('../lib/auth-utils.js')

// ── Helpers ──────────────────────────────────────────────────────────────────
function buildApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/admin', adminRouter)
  // Minimal protected /api/vaults endpoint to verify impersonation token auth
  app.get('/api/vaults', authenticate, (req: Request, res: Response) => {
    res.status(200).json({
      vaults: [],
      user: req.user,
    })
  })
  return app
}

function makeAdminToken(adminId = 'admin-1'): string {
  const jti = `jti-${adminId}`
  sessions.set(jti, {
    userId: adminId,
    jti,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    revokedAt: null,
  })
  return generateAccessToken({ userId: adminId, role: 'ADMIN', jti })
}

// ── Tests ────────────────────────────────────────────────────────────────────
describe('Admin impersonation (#2020)', () => {
  const origAccessExpiresIn = process.env.JWT_ACCESS_EXPIRES_IN
  const origImpersonationExpiresIn = process.env.JWT_IMPERSONATION_EXPIRES_IN

  beforeEach(() => {
    jest.clearAllMocks()
    sessions.clear()
    delete process.env.JWT_ACCESS_EXPIRES_IN
    delete process.env.JWT_IMPERSONATION_EXPIRES_IN
  })

  afterEach(() => {
    if (origAccessExpiresIn === undefined) {
      delete process.env.JWT_ACCESS_EXPIRES_IN
    } else {
      process.env.JWT_ACCESS_EXPIRES_IN = origAccessExpiresIn
    }
    if (origImpersonationExpiresIn === undefined) {
      delete process.env.JWT_IMPERSONATION_EXPIRES_IN
    } else {
      process.env.JWT_IMPERSONATION_EXPIRES_IN = origImpersonationExpiresIn
    }
  })

  it('issues an impersonation token whose jti matches the recorded session, authenticates on GET /api/vaults with impersonator, and is revoked by revoke-sessions', async () => {
    const adminToken = makeAdminToken('admin-1')
    mockPrismaUserFindUnique.mockResolvedValueOnce({ id: 'user-target', role: 'USER' })

    const app = buildApp()
    const impRes = await request(app)
      .post('/api/admin/impersonate/user-target')
      .set('Authorization', `Bearer ${adminToken}`)

    expect(impRes.status).toBe(200)
    expect(impRes.body.accessToken).toBeDefined()
    expect(impRes.body.userId).toBe('user-target')
    expect(impRes.body.role).toBe('USER')

    const impersonationToken: string = impRes.body.accessToken
    const decoded = verifyAccessToken(impersonationToken)
    expect(decoded.jti).toBeDefined()
    expect(decoded.impersonator).toBe('admin-1')
    expect(decoded.userId).toBe('user-target')

    // The recorded session must share the exact same jti
    expect(mockRecordSession).toHaveBeenCalledTimes(1)
    const [recordedUserId, recordedJti] = mockRecordSession.mock.calls[0]
    expect(recordedUserId).toBe('user-target')
    expect(recordedJti).toBe(decoded.jti)

    // Impersonation token authenticates on GET /api/vaults and carries impersonator
    const vaultsRes = await request(app)
      .get('/api/vaults')
      .set('Authorization', `Bearer ${impersonationToken}`)

    expect(vaultsRes.status).toBe(200)
    expect(vaultsRes.body.user.userId).toBe('user-target')
    expect(vaultsRes.body.user.impersonator).toBe('admin-1')

    // Revoking target user's sessions invalidates the impersonation token
    const revokeRes = await request(app)
      .post('/api/admin/users/user-target/revoke-sessions')
      .set('Authorization', `Bearer ${adminToken}`)

    expect(revokeRes.status).toBe(200)

    const vaultsAfterRevoke = await request(app)
      .get('/api/vaults')
      .set('Authorization', `Bearer ${impersonationToken}`)

    expect(vaultsAfterRevoke.status).toBe(401)
  })

  it('returns 403 and logs impersonation.denied when targeting an ADMIN user', async () => {
    const adminToken = makeAdminToken('admin-1')
    mockPrismaUserFindUnique.mockResolvedValueOnce({ id: 'admin-2', role: 'ADMIN' })

    const app = buildApp()
    const res = await request(app)
      .post('/api/admin/impersonate/admin-2')
      .set('Authorization', `Bearer ${adminToken}`)

    expect(res.status).toBe(403)
    expect(mockRecordSession).not.toHaveBeenCalled()
    expect(mockCreateAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actor_user_id: 'admin-1',
        action: 'impersonation.denied',
        target_type: 'user',
        target_id: 'admin-2',
      }),
    )
  })

  it('returns 403 and logs impersonation.denied when targeting yourself', async () => {
    const adminToken = makeAdminToken('admin-1')

    const app = buildApp()
    const res = await request(app)
      .post('/api/admin/impersonate/admin-1')
      .set('Authorization', `Bearer ${adminToken}`)

    expect(res.status).toBe(403)
    expect(mockRecordSession).not.toHaveBeenCalled()
    expect(mockCreateAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actor_user_id: 'admin-1',
        action: 'impersonation.denied',
        target_type: 'user',
        target_id: 'admin-1',
      }),
    )
  })

  it('honours JWT_ACCESS_EXPIRES_IN for normal access tokens and JWT_IMPERSONATION_EXPIRES_IN only for impersonation', () => {
    process.env.JWT_ACCESS_EXPIRES_IN = '30m'
    process.env.JWT_IMPERSONATION_EXPIRES_IN = '5m'

    const accessToken = generateAccessToken({ userId: 'u-1', role: 'USER', jti: 'jti-1' })
    const decodedAccess = jwt.decode(accessToken) as { iat: number; exp: number }
    expect(decodedAccess.exp - decodedAccess.iat).toBe(30 * 60)

    const impToken = generateImpersonationToken('admin-1', 'u-1', 'USER', { jti: 'jti-imp' })
    const decodedImp = jwt.decode(impToken) as { iat: number; exp: number; jti: string }
    expect(decodedImp.jti).toBe('jti-imp')
    expect(decodedImp.exp - decodedImp.iat).toBe(5 * 60)
  })

  it('parseExpiresInToMs parses s, m, h, d, numeric values, and falls back cleanly', () => {
    expect(parseExpiresInToMs('30s')).toBe(30 * 1000)
    expect(parseExpiresInToMs('15m')).toBe(15 * 60 * 1000)
    expect(parseExpiresInToMs('2h')).toBe(2 * 60 * 60 * 1000)
    expect(parseExpiresInToMs('1d')).toBe(24 * 60 * 60 * 1000)
    expect(parseExpiresInToMs('120')).toBe(120 * 1000)
    expect(parseExpiresInToMs(60)).toBe(60 * 1000)
    expect(parseExpiresInToMs('invalid', 15 * 60 * 1000)).toBe(15 * 60 * 1000)
  })
})
