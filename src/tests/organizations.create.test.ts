import { describe, it, expect, beforeEach, jest } from '@jest/globals'
import request from 'supertest'
import express, { type Request, type Response, type NextFunction } from 'express'

const trx = jest.fn<(table: string) => unknown>()
const dbMock = {
  transaction: jest.fn(async (callback: (trxFn: typeof trx) => Promise<unknown>) => callback(trx)),
}
const createOrganization = jest.fn<(input: unknown, trx?: unknown) => Promise<unknown>>()
const createMembership = jest.fn<(input: unknown, trx?: unknown) => Promise<unknown>>()
const createAuditLog = jest.fn<(entry: unknown, trx?: unknown) => Promise<unknown>>()

let ownedOrganizationCount = 0

const membershipQuery = {
  where: jest.fn().mockReturnThis(),
  count: jest.fn().mockReturnThis(),
  first: jest.fn(async () => ({ count: String(ownedOrganizationCount) })),
}

trx.mockImplementation((table: string) => {
  if (table === 'memberships') return membershipQuery
  throw new Error(`unexpected table ${table}`)
})

jest.unstable_mockModule('../db/index.js', async () => ({ default: dbMock }))
jest.unstable_mockModule('../lib/audit-logs.js', async () => ({ createAuditLog }))
jest.unstable_mockModule('../services/organization.js', async () => ({ createOrganization }))
jest.unstable_mockModule('../services/membership.js', async () => ({ createMembership }))

const JWT_SECRET = process.env.JWT_SECRET ?? 'change-me-in-production'

function mockAuthenticate(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  req.user = { userId: 'user-1' } as Request['user']
  next()
}

jest.unstable_mockModule('../middleware/auth.js', async () => ({ authenticate: mockAuthenticate }))

const { organizationsRouter } = await import('../routes/organizations.js')
const { errorHandler } = await import('../middleware/errorHandler.js')

const app = express()
app.use(express.json())
app.use('/api/organizations', organizationsRouter)
app.use(errorHandler)

const auth = { Authorization: `Bearer ${JWT_SECRET}` }

const validBody = {
  name: 'Acme Org',
  slug: 'acme-org',
  metadata: { plan: 'pro' },
}

const org = { id: 'org-1', name: 'Acme Org', slug: 'acme-org', metadata: { plan: 'pro' } }

describe('POST /api/organizations', () => {
  beforeEach(() => {
    ownedOrganizationCount = 0
    dbMock.transaction.mockClear()
    trx.mockClear()
    createOrganization.mockReset()
    createMembership.mockReset()
    createAuditLog.mockReset()
    createOrganization.mockResolvedValue(org)
    createMembership.mockResolvedValue({ id: 'membership-1', role: 'owner' })
    createAuditLog.mockResolvedValue({ id: 'audit-1' })
  })

  it('returns 401 when no token is provided', async () => {
    const res = await request(app).post('/api/organizations').send(validBody)

    expect(res.status).toBe(401)
    expect(dbMock.transaction).not.toHaveBeenCalled()
  })

  it('returns 400 for a bad slug', async () => {
    const res = await request(app)
      .post('/api/organizations')
      .set(auth)
      .send({ ...validBody, slug: 'Bad_Slug' })

    expect(res.status).toBe(400)
    expect(createOrganization).not.toHaveBeenCalled()
  })

  it('returns 400 when metadata exceeds 4 KB', async () => {
    const res = await request(app)
      .post('/api/organizations')
      .set(auth)
      .send({ ...validBody, metadata: { blob: 'x'.repeat(4096) } })

    expect(res.status).toBe(400)
  })

  it('creates the organization and an owner membership in one transaction', async () => {
    const res = await request(app)
      .post('/api/organizations')
      .set(auth)
      .send(validBody)

    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({ id: 'org-1', slug: 'acme-org' })
    expect(dbMock.transaction).toHaveBeenCalledTimes(1)
    expect(createOrganization).toHaveBeenCalledWith(
      { name: 'Acme Org', slug: 'acme-org', metadata: { plan: 'pro' } },
      trx,
    )
    expect(createMembership).toHaveBeenCalledWith(
      { user_id: 'user-1', organization_id: 'org-1', role: 'owner' },
      trx,
    )
    expect(createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'organization.created',
        organization_id: 'org-1',
      }),
      trx,
    )
  })

  it('returns 409 slug already taken when the insert hits a unique violation', async () => {
    const uniqueError = Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
    })
    createOrganization.mockRejectedValue(uniqueError)

    const res = await request(app)
      .post('/api/organizations')
      .set(auth)
      .send(validBody)

    expect(res.status).toBe(409)
    expect(res.body.error.message).toBe('slug already taken')
    expect(createMembership).not.toHaveBeenCalled()
  })

  it('returns the creation limit error once the user owns 10 organizations', async () => {
    ownedOrganizationCount = 10

    const res = await request(app)
      .post('/api/organizations')
      .set(auth)
      .send(validBody)

    expect([403, 429]).toContain(res.status)
    expect(createOrganization).not.toHaveBeenCalled()
    expect(createMembership).not.toHaveBeenCalled()
  })
})
