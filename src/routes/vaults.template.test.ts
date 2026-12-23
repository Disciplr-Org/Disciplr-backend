/**
 * Route tests for GET /api/vaults/:id/template (issue #1990).
 *
 * The auth, read-access and store layers run through the real router and
 * `requireVaultReadAccess` guard; only the store, auth principal, and unrelated
 * route collaborators are stubbed so the template payload and 404/400
 * behaviour can be checked directly.
 */
import express from 'express'
import request from 'supertest'
import { jest, beforeEach, describe, expect, it } from '@jest/globals'

const VAULT_ID = '11111111-1111-4111-8111-111111111111'
const UNKNOWN_VAULT_ID = '22222222-2222-4222-8222-222222222222'
const CREATOR = 'creator-user'
const STRANGER = 'stranger-user'

const MOCK_VAULT = {
  id: VAULT_ID,
  amount: '5000',
  startDate: '2030-01-01T00:00:00.000Z',
  endDate: '2030-12-31T00:00:00.000Z',
  verifier: 'GVERIFIER000000000000000000000000000000000000000000000',
  successDestination: 'GSUCCESS00000000000000000000000000000000000000000000',
  failureDestination: 'GFAILURE00000000000000000000000000000000000000000000',
  creator: CREATOR,
  status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  lateCheckInWindowSecs: 0,
  milestones: [
    {
      id: 'ms-1',
      vaultId: VAULT_ID,
      title: 'First milestone',
      description: 'Complete phase 1',
      dueDate: '2030-06-01T00:00:00.000Z',
      amount: '2500',
      sortOrder: 0,
      verifierUserId: null,
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'ms-2',
      vaultId: VAULT_ID,
      title: 'Second milestone',
      description: null,
      dueDate: '2030-09-01T00:00:00.000Z',
      amount: '2500',
      sortOrder: 1,
      verifierUserId: null,
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  ],
}

let authenticatedUser: { userId: string; role: string } | null = { userId: CREATOR, role: 'USER' }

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
  requireScopes: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) =>
    next(),
}))

jest.unstable_mockModule('../services/vaultStore.js', () => ({
  getVaultById: jest.fn(async (id: string) => (id === VAULT_ID ? MOCK_VAULT : null)),
  getVaultETag: jest.fn(async () => null),
  listVaults: jest.fn(async () => []),
  createVaultWithMilestones: jest.fn(),
  cancelVaultById: jest.fn(),
  updateVaultById: jest.fn(),
}))

jest.unstable_mockModule('../db/index.js', () => {
  const noRows = () => ({
    where: () => ({
      first: async () => null,
    }),
  })
  return {
    default: noRows,
    db: noRows,
    pool: {},
  }
})

jest.unstable_mockModule('../models/organizations.js', () => ({
  getMemberRole: () => null,
  isOrgMember: () => false,
}))

jest.unstable_mockModule('../services/vault.service.js', () => ({
  VaultService: {
    getVaultTimeline: jest.fn(),
    getVaultsByUser: jest.fn(async () => []),
  },
}))

jest.unstable_mockModule('../services/vaultTransitions.js', () => ({
  disputeVault: jest.fn(),
  resolveDispute: jest.fn(),
}))

jest.unstable_mockModule('../services/soroban.js', () => ({
  buildVaultCreationPayload: jest.fn(),
}))

jest.unstable_mockModule('../services/analytics.service.js', () => ({
  updateAnalyticsSummary: jest.fn(),
}))

jest.unstable_mockModule('../lib/audit-logs.js', () => ({
  createAuditLog: jest.fn(),
}))

jest.unstable_mockModule('../services/vaultCreationIdempotency.js', () => ({
  createVaultIdempotently: jest.fn(),
  VaultCreationIdempotencyConflictError: class VaultCreationIdempotencyConflictError extends Error {},
  VaultCreationInProgressError: class VaultCreationInProgressError extends Error {},
  VaultCreationOwnerError: class VaultCreationOwnerError extends Error {},
}))

const { vaultsRouter } = await import('./vaults.js')

const app = express()
app.use(express.json())
app.use('/api/vaults', vaultsRouter)

beforeEach(() => {
  authenticatedUser = { userId: CREATOR, role: 'USER' }
})

describe('GET /api/vaults/:id/template', () => {
  it('returns the prefill payload for the creator without ids, status or timestamps', async () => {
    const res = await request(app).get(`/api/vaults/${VAULT_ID}/template`)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      amount: '5000',
      verifier: MOCK_VAULT.verifier,
      successDestination: MOCK_VAULT.successDestination,
      failureDestination: MOCK_VAULT.failureDestination,
      milestones: [
        {
          title: 'First milestone',
          description: 'Complete phase 1',
          dueDate: '2030-06-01T00:00:00.000Z',
          amount: '2500',
        },
        {
          title: 'Second milestone',
          description: null,
          dueDate: '2030-09-01T00:00:00.000Z',
          amount: '2500',
        },
      ],
    })
    expect(res.body).not.toHaveProperty('id')
    expect(res.body).not.toHaveProperty('status')
    expect(res.body).not.toHaveProperty('creator')
    expect(res.body).not.toHaveProperty('createdAt')
    expect(res.body.milestones[0]).not.toHaveProperty('id')
    expect(res.body.milestones[0]).not.toHaveProperty('vaultId')
  })

  it('returns 404 for a stranger, matching the vault detail route', async () => {
    authenticatedUser = { userId: STRANGER, role: 'USER' }

    const templateRes = await request(app).get(`/api/vaults/${VAULT_ID}/template`)
    const detailRes = await request(app).get(`/api/vaults/${VAULT_ID}`)

    expect(templateRes.status).toBe(404)
    expect(detailRes.status).toBe(404)
    expect(templateRes.body).toEqual(detailRes.body)
  })

  it('returns 404 for an unknown vault id', async () => {
    const res = await request(app).get(`/api/vaults/${UNKNOWN_VAULT_ID}/template`)

    expect(res.status).toBe(404)
    expect(res.body).toEqual({ error: 'Vault not found' })
  })

  it('returns 400 for an invalid vault id', async () => {
    const res = await request(app).get('/api/vaults/not-a-uuid/template')

    expect(res.status).toBe(400)
    expect(res.body.error).toEqual({
      code: 'VALIDATION_ERROR',
      message: 'Vault id must be a valid UUID',
    })
  })
})
