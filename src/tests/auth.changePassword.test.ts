import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import express from 'express'
import request from 'supertest'
import jwt from 'jsonwebtoken'

// ── Env setup before module imports ──────────────────────────────────────────
const TEST_SECRET = 'test-change-password-secret-at-least-32-chars!!'
process.env.JWT_SECRET = TEST_SECRET
process.env.JWT_ACCESS_SECRET = TEST_SECRET
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-at-least-32-chars!!'
process.env.DOWNLOAD_SECRET ??= 'test-download-secret-at-least-16-chars'
process.env.NODE_ENV = 'test'

// ── In-memory stores for realistic end-to-end route + service tests ──────────
interface UserRow {
  id: string
  email: string
  passwordHash: string
  role: string
  status?: string
  deletedAt?: Date | null
}

interface RefreshTokenRow {
  id: string
  token: string
  userId: string
  familyId: string | null
  revokedAt: Date | null
  expiresAt: Date
  replacedById?: string | null
}

interface SessionRow {
  userId: string
  jti: string
  revokedAt: Date | null
  expiresAt: Date
}

let users: Map<string, UserRow>
let refreshTokens: Map<string, RefreshTokenRow>
let sessions: Map<string, SessionRow>

const mockCreateAuditLog = jest.fn<any>().mockResolvedValue({ id: 'audit-1' })

const prismaMock: any = {
  user: {
    findUnique: jest.fn<any>(async ({ where }: any) => {
      if (where.id) return users.get(where.id) ?? null
      if (where.email) {
        for (const u of users.values()) {
          if (u.email === where.email) return u
        }
      }
      return null
    }),
    update: jest.fn<any>(async ({ where, data }: any) => {
      const existing = users.get(where.id)
      if (!existing) throw new Error('User not found')
      const updated = { ...existing, ...data }
      users.set(where.id, updated)
      return updated
    }),
  },
  refreshToken: {
    findUnique: jest.fn<any>(async ({ where, include }: any) => {
      const row = refreshTokens.get(where.token)
      if (!row) return null
      if (include?.user) {
        return { ...row, user: users.get(row.userId) ?? null }
      }
      return row
    }),
    updateMany: jest.fn<any>(async ({ where, data }: any) => {
      let count = 0
      for (const [key, row] of refreshTokens.entries()) {
        const matchesUser = where.userId === undefined || row.userId === where.userId
        const matchesToken = where.token === undefined || row.token === where.token
        const matchesFamily = where.familyId === undefined || row.familyId === where.familyId
        const matchesRevoked = where.revokedAt === undefined || row.revokedAt === where.revokedAt
        const matchesExpires =
          where.expiresAt?.gt === undefined || row.expiresAt.getTime() > where.expiresAt.gt.getTime()
        if (matchesUser && matchesToken && matchesFamily && matchesRevoked && matchesExpires) {
          refreshTokens.set(key, { ...row, ...data })
          count++
        }
      }
      return { count }
    }),
    create: jest.fn<any>(async ({ data }: any) => {
      const row: RefreshTokenRow = {
        id: `rt-${refreshTokens.size + 1}`,
        token: data.token,
        userId: data.userId,
        familyId: data.familyId ?? null,
        revokedAt: null,
        expiresAt: data.expiresAt,
      }
      refreshTokens.set(row.token, row)
      return row
    }),
    update: jest.fn<any>(async ({ where, data }: any) => {
      for (const [key, row] of refreshTokens.entries()) {
        if (row.id === where.id) {
          const updated = { ...row, ...data }
          refreshTokens.set(key, updated)
          return updated
        }
      }
      throw new Error('Refresh token not found')
    }),
  },
  $executeRaw: jest.fn<any>(async (strings: TemplateStringsArray, ...values: any[]) => {
    const sql = strings.join(' ')
    if (sql.includes('UPDATE "sessions"') && sql.includes('SET "revoked_at"')) {
      const [now, userId, keepJti] = values
      let count = 0
      for (const [jti, row] of sessions.entries()) {
        if (row.userId === userId && row.revokedAt === null) {
          if (keepJti && jti === keepJti) continue
          sessions.set(jti, { ...row, revokedAt: now })
          count++
        }
      }
      return count
    }
    return 0
  }),
  $transaction: jest.fn<any>(async (cb: (tx: any) => Promise<any>) => cb(prismaMock)),
}

jest.unstable_mockModule('../lib/prismaScope.js', () => ({
  getPrisma: () => prismaMock,
  prismaStorage: { getStore: () => undefined },
}))

jest.unstable_mockModule('../lib/prisma.js', () => ({
  prisma: prismaMock,
}))

jest.unstable_mockModule('../lib/audit-logs.js', () => ({
  createAuditLog: mockCreateAuditLog,
}))

jest.unstable_mockModule('../services/session.js', () => ({
  recordSession: jest.fn<any>(async (userId: string, jti: string, expiresAt: Date) => {
    sessions.set(jti, { userId, jti, revokedAt: null, expiresAt })
  }),
  validateSession: jest.fn<any>(async (jti: string) => {
    const s = sessions.get(jti)
    return Boolean(s && s.revokedAt === null && s.expiresAt.getTime() > Date.now())
  }),
  revokeSession: jest.fn<any>(async (jti: string) => {
    const s = sessions.get(jti)
    if (s) sessions.set(jti, { ...s, revokedAt: new Date() })
  }),
  revokeAllUserSessions: jest.fn<any>(async (userId: string) => {
    for (const [jti, s] of sessions.entries()) {
      if (s.userId === userId && s.revokedAt === null) {
        sessions.set(jti, { ...s, revokedAt: new Date() })
      }
    }
  }),
}))

const { authRouter } = await import('../routes/auth.js')
const { errorHandler } = await import('../middleware/errorHandler.js')
const { authenticate } = await import('../middleware/auth.js')
const { hashPassword, generateRefreshToken, hashToken } = await import('../lib/auth-utils.js')

function buildApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/auth', authRouter)
  app.use('/api/v1/auth', authRouter)
  app.get('/api/protected', authenticate, (_req, res) => {
    res.status(200).json({ ok: true })
  })
  app.use(errorHandler)
  return app
}

function makeAccessToken(userId: string, jti: string, role = 'USER') {
  return jwt.sign({ userId, role, jti }, TEST_SECRET, {
    expiresIn: '15m',
    issuer: 'disciplr',
    audience: 'disciplr-api',
  })
}

describe('POST /api/auth/change-password', () => {
  const originalBreached = process.env.AUTH_BREACHED_PASSWORDS
  const originalBreachedEnabled = process.env.AUTH_BREACHED_PASSWORDS_ENABLED

  beforeEach(() => {
    jest.clearAllMocks()
    users = new Map()
    refreshTokens = new Map()
    sessions = new Map()
    delete process.env.AUTH_BREACHED_PASSWORDS
    delete process.env.AUTH_BREACHED_PASSWORDS_ENABLED
  })

  afterEach(() => {
    if (originalBreached === undefined) delete process.env.AUTH_BREACHED_PASSWORDS
    else process.env.AUTH_BREACHED_PASSWORDS = originalBreached

    if (originalBreachedEnabled === undefined) delete process.env.AUTH_BREACHED_PASSWORDS_ENABLED
    else process.env.AUTH_BREACHED_PASSWORDS_ENABLED = originalBreachedEnabled
  })

  it('returns 200, revokes all refresh tokens and other sessions, keeps caller access token alive, and writes audit log without password material', async () => {
    const userId = '11111111-1111-4111-8111-111111111111'
    const currentPassword = 'OldPassword123!'
    const newPassword = 'NewStrongPassword456!'
    const passwordHash = await hashPassword(currentPassword)

    users.set(userId, { id: userId, email: 'alice@example.com', passwordHash, role: 'USER' })

    const callerJti = 'jti-caller-active'
    const otherJti = 'jti-other-device'
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000)
    sessions.set(callerJti, { userId, jti: callerJti, revokedAt: null, expiresAt })
    sessions.set(otherJti, { userId, jti: otherJti, revokedAt: null, expiresAt })

    const oldRefreshToken = generateRefreshToken({ userId })
    refreshTokens.set(hashToken(oldRefreshToken), {
      id: 'rt-1',
      token: hashToken(oldRefreshToken),
      userId,
      familyId: 'fam-1',
      revokedAt: null,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    })

    const callerToken = makeAccessToken(userId, callerJti)
    const otherToken = makeAccessToken(userId, otherJti)
    const app = buildApp()

    const res = await request(app)
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${callerToken}`)
      .send({ currentPassword, newPassword })

    expect(res.status).toBe(200)
    expect(res.body.user).toEqual({ id: userId, email: 'alice@example.com', role: 'USER' })

    // Old refresh token must now fail POST /refresh with 401
    const refreshRes = await request(app)
      .post('/api/auth/refresh')
      .send({ refreshToken: oldRefreshToken })
    expect(refreshRes.status).toBe(401)

    // Caller's access token still works
    const callerProtectedRes = await request(app)
      .get('/api/protected')
      .set('Authorization', `Bearer ${callerToken}`)
    expect(callerProtectedRes.status).toBe(200)

    // Other device's access token is revoked
    const otherProtectedRes = await request(app)
      .get('/api/protected')
      .set('Authorization', `Bearer ${otherToken}`)
    expect(otherProtectedRes.status).toBe(401)

    // Audit log written with auth.password_changed and no password material
    expect(mockCreateAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actor_user_id: userId,
        action: 'auth.password_changed',
        target_type: 'user',
        target_id: userId,
      }),
    )
    const auditCall = mockCreateAuditLog.mock.calls.find(
      (call: any[]) => call[0]?.action === 'auth.password_changed',
    )
    expect(auditCall).toBeDefined()
    const serializedMeta = JSON.stringify(auditCall![0].metadata ?? {})
    expect(serializedMeta).not.toContain(currentPassword)
    expect(serializedMeta).not.toContain(newPassword)
  })

  it('returns 401 for wrong current password and counts toward per-account login throttle', async () => {
    const userId = '22222222-2222-4222-8222-222222222222'
    const passwordHash = await hashPassword('CorrectPassword123!')
    users.set(userId, { id: userId, email: 'bob@example.com', passwordHash, role: 'USER' })

    const jti = 'jti-bob'
    sessions.set(jti, { userId, jti, revokedAt: null, expiresAt: new Date(Date.now() + 15 * 60 * 1000) })
    const token = makeAccessToken(userId, jti)
    const app = buildApp()

    // 5 failed attempts return 401
    for (let i = 0; i < 5; i++) {
      const res = await request(app)
        .post('/api/auth/change-password')
        .set('Authorization', `Bearer ${token}`)
        .send({ currentPassword: 'WrongPassword123!', newPassword: 'NewStrongPassword456!' })
      expect(res.status).toBe(401)
    }

    // 6th attempt is throttled by accountLoginLimiter with 429
    const throttledRes = await request(app)
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${token}`)
      .send({ currentPassword: 'WrongPassword123!', newPassword: 'NewStrongPassword456!' })
    expect(throttledRes.status).toBe(429)
  })

  it('returns 400 when newPassword === currentPassword', async () => {
    const userId = '33333333-3333-4333-8333-333333333333'
    const passwordHash = await hashPassword('SamePassword123!')
    users.set(userId, { id: userId, email: 'carol@example.com', passwordHash, role: 'USER' })

    const jti = 'jti-carol'
    sessions.set(jti, { userId, jti, revokedAt: null, expiresAt: new Date(Date.now() + 15 * 60 * 1000) })
    const token = makeAccessToken(userId, jti)
    const app = buildApp()

    const res = await request(app)
      .post('/api/v1/auth/change-password')
      .set('Authorization', `Bearer ${token}`)
      .send({ currentPassword: 'SamePassword123!', newPassword: 'SamePassword123!' })

    expect(res.status).toBe(400)
  })

  it('returns 400 with the existing policy message for a breached new password', async () => {
    process.env.AUTH_BREACHED_PASSWORDS = 'breachedpassword123!'
    process.env.AUTH_BREACHED_PASSWORDS_ENABLED = 'true'

    const userId = '44444444-4444-4444-8444-444444444444'
    const passwordHash = await hashPassword('CurrentValid123!')
    users.set(userId, { id: userId, email: 'dave@example.com', passwordHash, role: 'USER' })

    const jti = 'jti-dave'
    sessions.set(jti, { userId, jti, revokedAt: null, expiresAt: new Date(Date.now() + 15 * 60 * 1000) })
    const token = makeAccessToken(userId, jti)
    const app = buildApp()

    const res = await request(app)
      .post('/api/auth/change-password')
      .set('Authorization', `Bearer ${token}`)
      .send({ currentPassword: 'CurrentValid123!', newPassword: 'BreachedPassword123!' })

    expect(res.status).toBe(400)
    expect(JSON.stringify(res.body)).toContain('Password rejected')
  })
})
