import express from 'express'
import request from 'supertest'
import { jest, describe, it, expect, beforeEach } from '@jest/globals'

const VALID_FLAG_NAMES = [
  'ENTERPRISE_ANALYTICS',
  'MULTI_VERIFIER_ENABLED',
  'ORGANIZATION_QUOTAS',
  'ADVANCED_ANALYTICS',
]

type StoredFlag = {
  enabled: boolean
  rollout_percentage?: number | null
  rules?: unknown
}

const globalFlags = new Map<string, StoredFlag>()
const orgFlags = new Map<string, Map<string, StoredFlag>>()

const mockGetFlag = jest.fn(async (name: string, orgId: string | null) => {
  if (orgId) {
    const override = orgFlags.get(orgId)?.get(name)
    if (override) return override.enabled
  }
  return globalFlags.get(name)?.enabled ?? false
})

const mockSetFlag = jest.fn(
  async (
    name: string,
    orgId: string | null,
    enabled: boolean,
    options?: { rollout_percentage?: number | null; rules?: unknown },
  ) => {
    const entry: StoredFlag = {
      enabled,
      ...(options && 'rollout_percentage' in options
        ? { rollout_percentage: options.rollout_percentage }
        : {}),
      ...(options && 'rules' in options ? { rules: options.rules } : {}),
    }

    if (orgId) {
      const flags = orgFlags.get(orgId) ?? new Map<string, StoredFlag>()
      flags.set(name, entry)
      orgFlags.set(orgId, flags)
    } else {
      globalFlags.set(name, entry)
    }

    return enabled
  },
)

const mockGetAllFlags = jest.fn(async (orgId: string | null) => {
  const flags: Record<string, boolean> = {}

  for (const [name, entry] of globalFlags) {
    flags[name] = entry.enabled
  }

  if (orgId) {
    for (const [name, entry] of orgFlags.get(orgId) ?? new Map<string, StoredFlag>()) {
      flags[name] = entry.enabled
    }
  }

  return flags
})

const mockClearCache = jest.fn(async () => {})
const mockIsValidFeatureFlag = jest.fn((value: string) => VALID_FLAG_NAMES.includes(value))

const mockCreateAuditLog = jest.fn(async (_entry: unknown) => ({
  id: 'audit-1',
  created_at: new Date().toISOString(),
}))

const authMiddleware = (req: any, res: any, next: () => void) => {
  const header = req.headers?.authorization as string | undefined
  if (!header?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  const token = header.slice(7)
  if (token === 'admin') {
    req.user = { userId: 'admin-1', role: 'ADMIN' }
    next()
    return
  }
  if (token === 'user') {
    req.user = { userId: 'user-1', role: 'USER' }
    next()
    return
  }
  if (token === 'member') {
    req.user = { userId: 'member-1', role: 'USER' }
    next()
    return
  }
  if (token === 'outsider') {
    req.user = { userId: 'outsider-1', role: 'USER' }
    next()
    return
  }

  res.status(401).json({ error: 'Unauthorized' })
}

const dbMock = jest.fn((table: string) => {
  if (table === 'organizations') {
    return {
      where: (conditions: Record<string, unknown>) => ({
        first: async () => (conditions.id === 'org-1' ? { id: 'org-1' } : undefined),
      }),
    }
  }

  if (table === 'org_members') {
    return {
      where: (conditions: Record<string, unknown>) => ({
        first: async () => {
          if (conditions.org_id !== 'org-1') return undefined
          if (conditions.user_id === 'member-1') return { role: 'member' }
          if (conditions.user_id === 'admin-1') return { role: 'admin' }
          return undefined
        },
      }),
    }
  }

  return {}
})

const passThrough = (_req: unknown, _res: unknown, next: () => void) => next()

jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticate: authMiddleware,
  getAuthenticatedUserId: (req: any) => req.user?.userId ?? null,
}))

jest.unstable_mockModule('../middleware/rateLimiter.js', () => ({
  metricsRateLimiter: passThrough,
  orgAnalyticsRateLimiter: passThrough,
  orgReadRateLimiter: passThrough,
  orgWriteRateLimiter: passThrough,
}))

jest.unstable_mockModule('../middleware/queryParser.js', () => ({
  queryParser: () => passThrough,
}))

jest.unstable_mockModule('../middleware/stepUp.js', () => ({
  requireStepUp: () => passThrough,
}))

jest.unstable_mockModule('../middleware/confirmationToken.js', () => ({
  requireConfirmationToken: () => passThrough,
  issueConfirmationToken: jest.fn(),
  approveConfirmationToken: jest.fn(),
  VALID_DESTRUCTIVE_ACTIONS: new Set(),
}))

jest.unstable_mockModule('../lib/audit-logs.js', () => ({
  createAuditLog: mockCreateAuditLog,
  getAuditLogById: jest.fn(),
  listAuditLogs: jest.fn(),
  exportAuditLogsForOrganization: jest.fn(),
  verifyAuditLogChain: jest.fn(),
}))

jest.unstable_mockModule('../services/featureFlags.js', () => ({
  getFlag: mockGetFlag,
  setFlag: mockSetFlag,
  getAllFlags: mockGetAllFlags,
  clearCache: mockClearCache,
  isValidFeatureFlag: mockIsValidFeatureFlag,
}))

jest.unstable_mockModule('../db/index.js', () => ({
  default: dbMock,
  db: dbMock,
  pool: null,
}))

jest.unstable_mockModule('../db/knex.js', () => ({
  db: jest.fn(),
}))

jest.unstable_mockModule('../services/user.service.js', () => ({
  userService: {},
  DeleteResult: {},
}))

jest.unstable_mockModule('../services/session.js', () => ({
  forceRevokeUserSessions: jest.fn(),
  recordSession: jest.fn(),
}))

jest.unstable_mockModule('../services/vaultStore.js', () => ({
  cancelVaultById: jest.fn(),
}))

jest.unstable_mockModule('../services/dbMetrics.js', () => ({
  getDBHealthMetrics: jest.fn(),
  getSlowQueryBuffer: jest.fn(),
}))

jest.unstable_mockModule('../security/abuse-monitor.js', () => ({
  getAbuseCategoryCounts: jest.fn(() => ({})),
}))

jest.unstable_mockModule('../services/checkpointStore.js', () => ({
  CheckpointStore: class {},
}))

jest.unstable_mockModule('../services/monitor.js', () => ({
  getLatestListenerLag: jest.fn(),
}))

jest.unstable_mockModule('../lib/auth-utils.js', () => ({
  generateImpersonationToken: jest.fn(),
  parseExpiresInToMs: jest.fn(),
}))

jest.unstable_mockModule('../lib/prismaScope.js', () => ({
  getPrisma: jest.fn(),
}))

jest.unstable_mockModule('../services/embeddingProvider.js', () => ({
  detectEmbeddingDrift: jest.fn(),
  CURRENT_EMBEDDING_MODEL_VERSION: 'test',
  createEmbeddingProvider: jest.fn(),
}))

jest.unstable_mockModule('../services/evidenceReindex.js', () => ({
  runReindexBatches: jest.fn(),
  EMBEDDING_REINDEX_JOB_NAME: 'test-reindex',
}))

jest.unstable_mockModule('../repositories/milestoneRepository.js', () => ({
  MilestoneRepository: class {},
}))

jest.unstable_mockModule('../services/backfillCursorStore.js', () => ({
  BackfillCursorStore: class {},
}))

jest.unstable_mockModule('../services/transactionETL.js', () => ({
  TransactionETLService: class {},
}))

jest.unstable_mockModule('../services/etlWorker.js', () => ({
  resolveETLConfig: jest.fn(),
}))

jest.unstable_mockModule('../services/analytics.service.js', () => ({
  getOrgRiskAnalytics: jest.fn(),
}))

jest.unstable_mockModule('../services/orgAnalytics.js', () => ({
  getOrgAnalytics: jest.fn(),
  listOrgVaultsForRiskAnalytics: jest.fn(),
}))

jest.unstable_mockModule('../services/cohortRetention.js', () => ({
  getCohortRetention: jest.fn(),
}))

jest.unstable_mockModule('../services/team.js', () => ({
  getTeamRollup: jest.fn(),
}))

jest.unstable_mockModule('../services/analyticsReports.js', () => ({
  getOrgReports: jest.fn(),
}))

jest.unstable_mockModule('../services/exportS3.js', () => ({
  resolveS3Config: jest.fn(),
  getExportSignedUrl: jest.fn(),
}))

jest.unstable_mockModule('../utils/pagination.js', () => ({
  parsePaginationParams: jest.fn(),
}))

const { adminRouter } = await import('./admin.js')
const { orgAnalyticsRouter } = await import('./orgAnalytics.js')
const { errorHandler } = await import('../middleware/errorHandler.js')

const app = express()
app.use(express.json())
app.use('/api/admin', adminRouter)
app.use('/api/organizations', orgAnalyticsRouter)
app.use(errorHandler)

function bearer(token: string) {
  return { Authorization: `Bearer ${token}` }
}

describe('feature flag routes', () => {
  beforeEach(() => {
    globalFlags.clear()
    orgFlags.clear()
    for (const name of VALID_FLAG_NAMES) {
      globalFlags.set(name, { enabled: false })
    }
  })

  it('denies non-admin PUT with 403', async () => {
    const res = await request(app)
      .put('/api/admin/feature-flags/ENTERPRISE_ANALYTICS')
      .set(bearer('user'))
      .send({ enabled: true })

    expect(res.status).toBe(403)
    expect(mockSetFlag).not.toHaveBeenCalled()
  })

  it('rejects an invalid feature flag name with 400', async () => {
    const res = await request(app)
      .put('/api/admin/feature-flags/NOT_A_FLAG')
      .set(bearer('admin'))
      .send({ enabled: true })

    expect(res.status).toBe(400)
    expect(mockSetFlag).not.toHaveBeenCalled()
  })

  it('rejects rollout_percentage greater than 100 with 400', async () => {
    const res = await request(app)
      .put('/api/admin/feature-flags/ENTERPRISE_ANALYTICS')
      .set(bearer('admin'))
      .send({ enabled: true, rollout_percentage: 101 })

    expect(res.status).toBe(400)
    expect(mockSetFlag).not.toHaveBeenCalled()
  })

  it('rejects rules with unsupported operators with 400', async () => {
    const res = await request(app)
      .put('/api/admin/feature-flags/ENTERPRISE_ANALYTICS')
      .set(bearer('admin'))
      .send({
        enabled: true,
        rules: [{ attribute: 'plan', operator: 'gt', value: 'free' }],
      })

    expect(res.status).toBe(400)
    expect(mockSetFlag).not.toHaveBeenCalled()
  })

  it('valid PUT writes an audit log and the next org GET reflects the override', async () => {
    const putRes = await request(app)
      .put('/api/admin/feature-flags/ENTERPRISE_ANALYTICS?orgId=org-1')
      .set(bearer('admin'))
      .send({ enabled: true })

    expect(putRes.status).toBe(200)
    expect(mockSetFlag).toHaveBeenCalledWith(
      'ENTERPRISE_ANALYTICS',
      'org-1',
      true,
    )
    expect(mockClearCache).toHaveBeenCalled()

    expect(mockCreateAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'feature_flag.updated',
        target_type: 'feature_flag',
        target_id: 'ENTERPRISE_ANALYTICS',
        metadata: expect.objectContaining({
          name: 'ENTERPRISE_ANALYTICS',
          orgId: 'org-1',
          before: false,
          after: true,
        }),
      }),
    )

    const getRes = await request(app)
      .get('/api/organizations/org-1/feature-flags')
      .set(bearer('member'))

    expect(getRes.status).toBe(200)
    expect(getRes.body.ENTERPRISE_ANALYTICS).toBe(true)
    for (const value of Object.values(getRes.body)) {
      expect(typeof value).toBe('boolean')
    }
  })

  it('returns 403 when a non-member reads org feature flags', async () => {
    const res = await request(app)
      .get('/api/organizations/org-1/feature-flags')
      .set(bearer('outsider'))

    expect(res.status).toBe(403)
    expect(mockGetAllFlags).not.toHaveBeenCalled()
  })

  it('admin GET returns all flags and supports org overrides', async () => {
    orgFlags.set('org-1', new Map([['ADVANCED_ANALYTICS', { enabled: true }]]))

    const res = await request(app)
      .get('/api/admin/feature-flags?orgId=org-1')
      .set(bearer('admin'))

    expect(res.status).toBe(200)
    expect(res.body.ADVANCED_ANALYTICS).toBe(true)
    expect(res.body.ENTERPRISE_ANALYTICS).toBe(false)
  })
})
