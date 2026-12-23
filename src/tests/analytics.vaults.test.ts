import { jest, describe, it, expect, beforeAll, beforeEach } from '@jest/globals'
import express from 'express'
import request from 'supertest'
import { randomUUID } from 'node:crypto'

let currentUser: { userId: string; role: string; orgId?: string } = {
  userId: 'user-owner',
  role: 'USER',
}

let currentApiKey: { orgId?: string; userId?: string; scopes: string[] } = {
  orgId: 'org-a',
  scopes: ['read:analytics', 'read:vaults'],
}

const mockQuery = jest.fn<() => Promise<{ rows: unknown[] }>>().mockResolvedValue({ rows: [] })

jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticate: (req: any, _res: any, next: any) => {
    req.user = currentUser
    next()
  },
}))

jest.unstable_mockModule('../middleware/apiKeyAuth.js', () => ({
  authenticateApiKey: () => (req: any, _res: any, next: any) => {
    req.apiKeyAuth = currentApiKey
    next()
  },
}))

jest.unstable_mockModule('../db/database.js', () => ({
  db: { query: mockQuery },
  readAnalyticsSummary: jest.fn().mockResolvedValue({}),
  updateAnalyticsSummary: jest.fn().mockResolvedValue(undefined),
  queryVaultStatsByPeriod: jest.fn(),
  queryVaultStatusBreakdownAllTime: jest.fn(),
  queryVaultStatusBreakdownByPeriod: jest.fn(),
  getTimeRangeFilter: jest.fn(),
}))

const { analyticsRouter } = await import('../routes/analytics.js')
const { getVaultPerformance } = await import('../services/vaultAnalytics.js')
const { createVaultWithMilestones, resetVaultStore } = await import('../services/vaultStore.js')
const { closeCache } = await import('../lib/cache.js')
const { updateAnalyticsSummary } = await import('../services/analytics.service.js')

function buildApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/analytics', analyticsRouter)
  return app
}

describe('Analytics vault endpoints (#2051)', () => {
  const app = buildApp()

  beforeEach(async () => {
    await closeCache()
    resetVaultStore()
    mockQuery.mockReset()
    mockQuery.mockResolvedValue({ rows: [] })
  })

  it('computes at_risk when 50% elapsed with 0 of 2 milestones completed', () => {
    const start = new Date('2026-01-01T00:00:00.000Z')
    const now = new Date('2026-01-11T00:00:00.000Z')
    const end = new Date('2026-01-21T00:00:00.000Z')

    const metrics = getVaultPerformance(
      {
        id: randomUUID(),
        amount: '1000',
        startDate: start.toISOString(),
        endDate: end.toISOString(),
        verifier: 'verifier-1',
        successDestination: 'GAAA',
        failureDestination: 'GBBB',
        creator: 'user-owner',
        status: 'active' as any,
        createdAt: start.toISOString(),
        lateCheckInWindowSecs: 0,
        milestones: [
          {
            id: randomUUID(),
            vaultId: 'v1',
            title: 'M1',
            description: null,
            dueDate: now.toISOString(),
            amount: '500',
            sortOrder: 0,
            verifierUserId: null,
            createdAt: start.toISOString(),
          },
          {
            id: randomUUID(),
            vaultId: 'v1',
            title: 'M2',
            description: null,
            dueDate: end.toISOString(),
            amount: '500',
            sortOrder: 1,
            verifierUserId: null,
            createdAt: start.toISOString(),
          },
        ],
      },
      { vaultId: 'v1', milestoneCount: 2, completedMilestones: 0, pendingMilestones: 2 },
      now,
    )

    expect(metrics.performance).toBe('at_risk')
    expect(metrics.completionRatio).toBe(0)
    expect(metrics.daysToDeadline).toBe(10)
  })

  it('returns 404 for unknown vault id and 404 for a stranger vault', async () => {
    const unknownId = randomUUID()
    currentUser = { userId: 'user-owner', role: 'USER' }

    const missingRes = await request(app).get(`/api/analytics/vaults/${unknownId}`)
    expect(missingRes.status).toBe(404)

    const { vault: ownerVault } = await createVaultWithMilestones({
      amount: '500',
      startDate: new Date(Date.now() - 10 * 86400000).toISOString(),
      endDate: new Date(Date.now() + 10 * 86400000).toISOString(),
      verifier: 'verifier-1',
      creator: 'user-owner',
      destinations: { success: 'GAAA', failure: 'GBBB' },
      milestones: [
        { title: 'M1', dueDate: new Date(Date.now() + 5 * 86400000).toISOString(), amount: '250' },
        { title: 'M2', dueDate: new Date(Date.now() + 10 * 86400000).toISOString(), amount: '250' },
      ],
    })

    // Stranger cannot read ownerVault -> 404
    currentUser = { userId: 'stranger-user', role: 'USER' }
    const strangerRes = await request(app).get(`/api/analytics/vaults/${ownerVault.id}`)
    expect(strangerRes.status).toBe(404)

    // Owner can read ownerVault -> 200 with real at_risk performance
    currentUser = { userId: 'user-owner', role: 'USER' }
    const ownerRes = await request(app).get(`/api/analytics/vaults/${ownerVault.id}`)
    expect(ownerRes.status).toBe(200)
    expect(ownerRes.body.vault_id).toBe(ownerVault.id)
    expect(ownerRes.body.performance).toBe('at_risk')
    expect(ownerRes.body.milestoneCount).toBe(2)
    expect(typeof ownerRes.body.verifiedAmount).toBe('string')
  })

  it('paginates org-A vaults across two pages without overlap and scopes overview to org-A', async () => {
    const { vault: v1 } = await createVaultWithMilestones({
      amount: '100',
      startDate: new Date(Date.now() - 86400000).toISOString(),
      endDate: new Date(Date.now() + 10 * 86400000).toISOString(),
      verifier: 'verifier-1',
      creator: 'user-a1',
      orgId: 'org-a',
      destinations: { success: 'GAAA', failure: 'GBBB' },
      milestones: [{ title: 'M1', dueDate: new Date(Date.now() + 86400000).toISOString(), amount: '100' }],
    })
    const { vault: v2 } = await createVaultWithMilestones({
      amount: '250',
      startDate: new Date(Date.now() - 86400000).toISOString(),
      endDate: new Date(Date.now() + 10 * 86400000).toISOString(),
      verifier: 'verifier-1',
      creator: 'user-a2',
      orgId: 'org-a',
      destinations: { success: 'GAAA', failure: 'GBBB' },
      milestones: [{ title: 'M1', dueDate: new Date(Date.now() + 86400000).toISOString(), amount: '250' }],
    })
    await createVaultWithMilestones({
      amount: '9999',
      startDate: new Date(Date.now() - 86400000).toISOString(),
      endDate: new Date(Date.now() + 10 * 86400000).toISOString(),
      verifier: 'verifier-2',
      creator: 'user-b',
      orgId: 'org-b',
      destinations: { success: 'GAAA', failure: 'GBBB' },
      milestones: [{ title: 'M1', dueDate: new Date(Date.now() + 86400000).toISOString(), amount: '9999' }],
    })

    currentApiKey = { orgId: 'org-a', scopes: ['read:analytics', 'read:vaults'] }

    const page1 = await request(app).get('/api/analytics/vaults?limit=1')
    expect(page1.status).toBe(200)
    expect(page1.body.vaults).toHaveLength(1)
    expect(page1.body.hasNextPage).toBe(true)
    expect(page1.body.nextCursor).toBeTruthy()

    const page2 = await request(app).get(
      `/api/analytics/vaults?limit=1&cursor=${encodeURIComponent(page1.body.nextCursor)}`,
    )
    expect(page2.status).toBe(200)
    expect(page2.body.vaults).toHaveLength(1)
    expect(page2.body.hasNextPage).toBe(false)

    const returnedIds = new Set([page1.body.vaults[0].vault_id, page2.body.vaults[0].vault_id])
    expect(returnedIds).toEqual(new Set([v1.id, v2.id]))

    const overview = await request(app).get('/api/analytics/overview')
    expect(overview.status).toBe(200)
    expect(overview.body.orgId).toBe('org-a')
    expect(typeof overview.body.totalLockedCapital).toBe('string')

    await updateAnalyticsSummary('org-a')
  })
})
