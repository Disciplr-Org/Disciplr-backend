/**
 * Route-level coverage for `PATCH /api/vaults/:id` (issue #2018).
 *
 * The handler used to pass `req.body` straight to `updateVaultById`, so any
 * authenticated caller could change a stranger's payout destination or set
 * `status` without the state machine. These tests pin the new boundary:
 *   - only the creator or an admin may patch (everyone else gets 404)
 *   - `status` and `creator` are rejected with 400
 *   - amount, verifier, and destinations are draft-only (409 otherwise)
 *   - stale revisions still fail with 409
 *
 * The store, auth middleware, audit log, and analytics are mocked; the express
 * router and the real zod schema run for real.
 */
import express from 'express'
import request from 'supertest'
import { randomUUID } from 'node:crypto'
import { jest } from '@jest/globals'

let authenticatedUser: { userId: string; role: string } | null = { userId: 'creator-1', role: 'USER' }

const mockGetVaultById = jest.fn<any>()
const mockUpdateVaultById = jest.fn<any>()
const mockCreateAuditLog = jest.fn<any>()

jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticate: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    if (authenticatedUser) req.user = authenticatedUser as any
    next()
  },
}))

jest.unstable_mockModule('../middleware/rbac.js', () => ({
  requireAdmin: (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}))

jest.unstable_mockModule('../middleware/apiKeyAuth.js', () => ({
  requireScopes: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}))

jest.unstable_mockModule('../services/vaultStore.js', () => ({
  getVaultById: mockGetVaultById,
  updateVaultById: mockUpdateVaultById,
  createVaultWithMilestones: jest.fn<any>(),
  listVaults: jest.fn<any>(),
  cancelVaultById: jest.fn<any>(),
  getVaultETag: jest.fn<any>(),
}))

jest.unstable_mockModule('../services/soroban.js', () => ({
  buildVaultCreationPayload: jest.fn<any>(),
}))

jest.unstable_mockModule('../services/vault.service.js', () => ({
  VaultService: {
    getVaultsByUser: jest.fn<any>(),
    getVaultById: jest.fn<any>(),
    updateVaultStatus: jest.fn<any>(),
    getVaultTimeline: jest.fn<any>(),
  },
}))

jest.unstable_mockModule('../lib/audit-logs.js', () => ({
  createAuditLog: mockCreateAuditLog,
}))

jest.unstable_mockModule('../services/analytics.service.js', () => ({
  updateAnalyticsSummary: jest.fn<any>(),
}))

const { vaultsRouter } = await import('../routes/vaults.js')

// Valid Stellar addresses (real checksums via StrKey).
const CREATOR = 'GBBM6BKZPEHWYO3E3YKREDPQXMS4VK35YLNU7NFBRI26RAN7GI5POFBB'
const SUCCESS = 'GAT7KQ5MRI34Y5M52Z2GZGQMOAZXUEGPV3U5SERQZQE4HHYBE4SH3X2N'
const FAILURE = 'GBWUD4PUYATGWVDMNN3VRQZL45GSY2ZG5QCWNM4AUGYXDCFKMQUF33JU'
const STRANGER = 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ'

const VAULT_ID = randomUUID()
const REVISION = '12345'

const makeVault = (overrides: Record<string, unknown> = {}) => ({
  id: VAULT_ID,
  amount: '1000',
  startDate: '2030-01-01T00:00:00.000Z',
  endDate: '2030-06-01T00:00:00.000Z',
  verifier: CREATOR,
  successDestination: SUCCESS,
  failureDestination: FAILURE,
  creator: CREATOR,
  status: 'draft',
  createdAt: '2026-01-01T00:00:00.000Z',
  milestones: [],
  lateCheckInWindowSecs: 0,
  ...overrides,
})

const app = express()
app.use(express.json())
app.use('/api/vaults', vaultsRouter)

const patch = (body: unknown, vaultId = VAULT_ID, revision: string | null = REVISION) => {
  const req = request(app).patch(`/api/vaults/${vaultId}`).send(body as any)
  return revision === null ? req : req.set('X-Vault-Revision', revision)
}

beforeEach(() => {
  jest.clearAllMocks()
  authenticatedUser = { userId: CREATOR, role: 'USER' }
  mockGetVaultById.mockResolvedValue(makeVault())
  mockUpdateVaultById.mockImplementation(async (_id: string, _rev: string, payload: Record<string, unknown>) =>
    makeVault({ ...payload }),
  )
  mockCreateAuditLog.mockResolvedValue({ id: 'audit-1' })
})

describe('PATCH /api/vaults/:id authorization', () => {
  it('returns 404 for a caller who is not the creator or an admin', async () => {
    authenticatedUser = { userId: STRANGER, role: 'USER' }

    const res = await patch({ failureDestination: STRANGER })

    expect(res.status).toBe(404)
    expect(mockUpdateVaultById).not.toHaveBeenCalled()
  })

  it('returns 404 for an unauthenticated caller', async () => {
    authenticatedUser = null

    const res = await patch({ failureDestination: STRANGER })

    expect(res.status).toBe(404)
    expect(mockUpdateVaultById).not.toHaveBeenCalled()
  })

  it('lets an admin patch another user’s draft vault', async () => {
    authenticatedUser = { userId: 'admin-1', role: 'ADMIN' }

    const res = await patch({ failureDestination: STRANGER })

    expect(res.status).toBe(200)
    expect(mockUpdateVaultById).toHaveBeenCalledWith(
      VAULT_ID,
      REVISION,
      { failureDestination: STRANGER },
    )
  })

  it('lets the creator patch a destination on a draft vault and records the fields', async () => {
    const res = await patch({ failureDestination: STRANGER })

    expect(res.status).toBe(200)
    expect(mockUpdateVaultById).toHaveBeenCalledWith(
      VAULT_ID,
      REVISION,
      { failureDestination: STRANGER },
    )
    expect(mockCreateAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actor_user_id: CREATOR,
        action: 'vault.updated',
        target_id: VAULT_ID,
        metadata: { fields: ['failureDestination'] },
      }),
    )
  })
})

describe('PATCH /api/vaults/:id field allow-list', () => {
  it('rejects status changes with 400 and names the field', async () => {
    const res = await patch({ status: 'completed' })

    expect(res.status).toBe(400)
    expect(res.body.error.rejectedFields).toEqual(['status'])
    expect(mockUpdateVaultById).not.toHaveBeenCalled()
  })

  it('rejects creator changes with 400', async () => {
    const res = await patch({ creator: STRANGER })

    expect(res.status).toBe(400)
    expect(res.body.error.rejectedFields).toEqual(['creator'])
    expect(mockUpdateVaultById).not.toHaveBeenCalled()
  })

  it('rejects an unknown key with 400 and lists it', async () => {
    const res = await patch({ foo: 1 })

    expect(res.status).toBe(400)
    expect(res.body.error.rejectedFields).toEqual(['foo'])
    expect(mockUpdateVaultById).not.toHaveBeenCalled()
  })

  it('rejects an invalid destination address with 400', async () => {
    const res = await patch({ failureDestination: 'not-a-stellar-address' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBeUndefined()
    expect(mockUpdateVaultById).not.toHaveBeenCalled()
  })

  it('rejects an empty body with 400', async () => {
    const res = await patch({})

    expect(res.status).toBe(400)
    expect(mockUpdateVaultById).not.toHaveBeenCalled()
  })

  it('requires the X-Vault-Revision header', async () => {
    const res = await patch({ failureDestination: STRANGER }, VAULT_ID, null)

    expect(res.status).toBe(400)
    expect(mockUpdateVaultById).not.toHaveBeenCalled()
  })
})

describe('PATCH /api/vaults/:id status gate', () => {
  it('rejects draft-only edits on an active vault with 409', async () => {
    mockGetVaultById.mockResolvedValue(makeVault({ status: 'active' }))

    const res = await patch({ failureDestination: STRANGER })

    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('VAULT_NOT_EDITABLE')
    expect(mockUpdateVaultById).not.toHaveBeenCalled()
  })

  it('rejects an amount change on a completed vault with 409', async () => {
    mockGetVaultById.mockResolvedValue(makeVault({ status: 'completed' }))

    const res = await patch({ amount: '2000' })

    expect(res.status).toBe(409)
    expect(mockUpdateVaultById).not.toHaveBeenCalled()
  })

  it('returns 409 for a stale revision', async () => {
    mockUpdateVaultById.mockRejectedValue(
      Object.assign(new Error('Vault update conflict'), { status: 409 }),
    )

    const res = await patch({ failureDestination: STRANGER })

    expect(res.status).toBe(409)
  })
})
