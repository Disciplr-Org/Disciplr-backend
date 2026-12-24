import { describe, it, expect, beforeEach, jest } from '@jest/globals'
import request from 'supertest'
import express, { type Request, type Response, type NextFunction } from 'express'
import jwt from 'jsonwebtoken'

// ── Mocks ─────────────────────────────────────────────────────────────────────

interface MockJoinedRow {
  id: string
  name: string
  slug: string
  role: string
  user_id: string
}

type DbMock = jest.Mock & {
  _rows: MockJoinedRow[]
}

const dbMock = jest.fn() as DbMock
dbMock._rows = []

dbMock.mockImplementation(() => {
  let userIdFilter: string | undefined

  const qb = {
    join: jest.fn().mockReturnThis(),
    where: jest.fn().mockImplementation((clause: Record<string, unknown>) => {
      if (typeof clause['memberships.user_id'] === 'string') {
        userIdFilter = clause['memberships.user_id']
      }
      return qb
    }),
    select: jest.fn().mockImplementation(() => {
      const filtered = userIdFilter
        ? dbMock._rows.filter((r) => r.user_id === userIdFilter)
        : dbMock._rows
      return Promise.resolve(
        filtered.map(({ id, name, slug, role }) => ({ id, name, slug, role })),
      )
    }),
  }

  return qb
})

jest.unstable_mockModule('../db/index.js', async () => ({ default: dbMock }))
jest.unstable_mockModule('../lib/audit-logs.js', async () => ({ createAuditLog: jest.fn() }))

const JWT_SECRET = process.env.JWT_SECRET ?? 'change-me-in-production'

function makeToken(userId = 'user-1', role = 'member') {
  return jwt.sign({ userId, role, sub: userId }, JWT_SECRET)
}

function mockAuthenticate(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  try {
    req.user = jwt.verify(authHeader.slice(7), JWT_SECRET) as Request['user']
    next()
  } catch {
    res.status(401).json({ error: 'Invalid token' })
  }
}

jest.unstable_mockModule('../middleware/auth.js', async () => ({ authenticate: mockAuthenticate }))

const { orgMembersRouter } = await import('../routes/orgMembers.js')
const { errorHandler } = await import('../middleware/errorHandler.js')

const app = express()
app.use(express.json())
app.use('/api/organizations', orgMembersRouter)
app.use('/api/v1/organizations', orgMembersRouter)
app.use(errorHandler)

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('GET /api/organizations', () => {
  beforeEach(() => {
    dbMock._rows = []
    dbMock.mockClear()
  })

  it('returns 401 when no token is provided', async () => {
    const res = await request(app).get('/api/organizations')
    expect(res.status).toBe(401)
  })

  it('returns empty organizations array when user has no memberships', async () => {
    const res = await request(app)
      .get('/api/organizations')
      .set('Authorization', `Bearer ${makeToken('user-empty')}`)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ organizations: [] })
  })

  it('deduplicates memberships in the same org and picks the highest role by ORG_ROLE_RANK', async () => {
    dbMock._rows = [
      { id: 'org-1', name: 'Acme Corp', slug: 'acme-corp', role: 'member', user_id: 'user-1' },
      { id: 'org-1', name: 'Acme Corp', slug: 'acme-corp', role: 'admin', user_id: 'user-1' },
      { id: 'org-1', name: 'Acme Corp', slug: 'acme-corp', role: 'viewer', user_id: 'user-1' },
    ]

    const res = await request(app)
      .get('/api/organizations')
      .set('Authorization', `Bearer ${makeToken('user-1')}`)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      organizations: [
        { id: 'org-1', name: 'Acme Corp', slug: 'acme-corp', role: 'admin' },
      ],
    })
  })

  it('sorts organizations by name and works on /api/v1/organizations', async () => {
    dbMock._rows = [
      { id: 'org-z', name: 'Zeta Labs', slug: 'zeta-labs', role: 'owner', user_id: 'user-1' },
      { id: 'org-a', name: 'Alpha Org', slug: 'alpha-org', role: 'member', user_id: 'user-1' },
      { id: 'org-other', name: 'Other Org', slug: 'other-org', role: 'admin', user_id: 'user-2' },
    ]

    const res = await request(app)
      .get('/api/v1/organizations')
      .set('Authorization', `Bearer ${makeToken('user-1')}`)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      organizations: [
        { id: 'org-a', name: 'Alpha Org', slug: 'alpha-org', role: 'member' },
        { id: 'org-z', name: 'Zeta Labs', slug: 'zeta-labs', role: 'owner' },
      ],
    })
  })

  it('supports ?limit= query parameter and rejects invalid limit', async () => {
    dbMock._rows = [
      { id: 'org-b', name: 'Beta Org', slug: 'beta-org', role: 'member', user_id: 'user-1' },
      { id: 'org-a', name: 'Alpha Org', slug: 'alpha-org', role: 'admin', user_id: 'user-1' },
    ]

    const limitedRes = await request(app)
      .get('/api/organizations?limit=1')
      .set('Authorization', `Bearer ${makeToken('user-1')}`)

    expect(limitedRes.status).toBe(200)
    expect(limitedRes.body).toEqual({
      organizations: [
        { id: 'org-a', name: 'Alpha Org', slug: 'alpha-org', role: 'admin' },
      ],
    })

    const invalidRes = await request(app)
      .get('/api/organizations?limit=0')
      .set('Authorization', `Bearer ${makeToken('user-1')}`)

    expect(invalidRes.status).toBe(400)
  })
})
