import { Router, type NextFunction, type Request, type Response } from 'express'
import { authenticate } from '../middleware/auth.js'
import { authenticateApiKey } from '../middleware/apiKeyAuth.js'
import { ApiScope } from '../types/auth.js'
import { UserRole } from '../types/user.js'
import type { PersistedVault } from '../types/vaults.js'
import { MilestoneService } from '../services/milestonesDb.js'
import { MilestoneRepositoryEnhanced } from '../repositories/milestoneRepositoryEnhanced.js'
import { utcNow, toUTCDate } from '../utils/timestamps.js'
import { db as knexDb } from '../db/index.js'
import { readAnalyticsSummary } from '../db/database.js'
import { isValidUUID } from './transactions.js'
import { requireVaultReadAccess } from '../services/vaultAccess.js'
import { listVaults, listVaultsByOrg } from '../services/vaultStore.js'
import { createAnalyticsBatchLoader } from '../services/analyticsBatchLoader.js'
import { renderOrgAnalyticsSnapshot } from '../services/analytics.service.js'
import { getVaultPerformance } from '../services/vaultAnalytics.js'
import { getOrSet } from '../lib/cache.js'
import { decodeCursor, encodeCursor } from '../utils/pagination.js'

export const analyticsRouter = Router()

// Initialize milestone service with database connection
const milestoneRepository = new MilestoneRepositoryEnhanced(knexDb)
const milestoneService = new MilestoneService(milestoneRepository)

type TrendGroupBy = 'day' | 'week'

interface TrendBucket {
  bucketStart: string
  bucketEnd: string
  total: number
  successes: number
  failures: number
}

const DAY_IN_MS = 24 * 60 * 60 * 1000
const WEEK_IN_MS = 7 * DAY_IN_MS

const logAnalyticsEvent = (event: string, details: Record<string, unknown>): void => {
  console.log(
    JSON.stringify({
      level: 'info',
      event,
      service: 'disciplr-backend',
      timestamp: utcNow(),
      ...details,
    }),
  )
}

const parseIsoDate = (value: unknown): Date | null => {
  if (typeof value !== 'string' || !value.trim()) {
    return null
  }

  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

const getBucketDuration = (groupBy: TrendGroupBy): number => {
  return groupBy === 'week' ? WEEK_IN_MS : DAY_IN_MS
}

const buildTrendBuckets = (
  from: Date,
  to: Date,
  groupBy: TrendGroupBy,
  events: any[],
): TrendBucket[] => {
  const bucketDuration = getBucketDuration(groupBy)
  const buckets = new Map<number, TrendBucket>()

  for (let cursor = from.getTime(); cursor <= to.getTime(); cursor += bucketDuration) {
    const bucketEnd = Math.min(cursor + bucketDuration - 1, to.getTime())
    buckets.set(cursor, {
      bucketStart: new Date(cursor).toISOString(),
      bucketEnd: new Date(bucketEnd).toISOString(),
      total: 0,
      successes: 0,
      failures: 0,
    })
  }

  for (const event of events) {
    const eventTime = new Date(event.timestamp).getTime()
    const bucketIndex = Math.floor((eventTime - from.getTime()) / bucketDuration)
    const bucketStart = from.getTime() + bucketIndex * bucketDuration
    const bucket = buckets.get(bucketStart)

    if (!bucket) {
      continue
    }

    bucket.total += 1
    if (event.status === 'success') {
      bucket.successes += 1
    } else {
      bucket.failures += 1
    }
  }

  return Array.from(buckets.values())
}

analyticsRouter.get('/summary', authenticate, async (_req, res) => {
  try {
    const summary = await readAnalyticsSummary()
    res.status(200).json(summary)
  } catch (error) {
    console.error('Failed to read analytics summary', error)
    res.status(500).json({ error: 'Failed to load analytics summary.' })
  }
})

const ANALYTICS_CACHE_TTL_SECONDS = 60

const requireValidVaultId = (req: Request, res: Response, next: NextFunction): void => {
  if (!isValidUUID(req.params.id)) {
    res.status(400).json({ error: 'Vault id must be a valid UUID' })
    return
  }
  next()
}

function paginateUserVaults(
  vaults: PersistedVault[],
  limit: number,
  cursor?: string,
): { vaults: PersistedVault[]; nextCursor: string | null; hasNextPage: boolean } {
  const safeLimit = Math.min(Math.max(1, limit), 100)
  const sorted = [...vaults].sort((a, b) => {
    const timeDiff = toUTCDate(b.createdAt).getTime() - toUTCDate(a.createdAt).getTime()
    if (timeDiff !== 0) return timeDiff
    return b.id < a.id ? -1 : b.id > a.id ? 1 : 0
  })

  let startIdx = 0
  if (cursor) {
    const { timestamp, id } = decodeCursor(cursor)
    startIdx = sorted.findIndex(
      (v) =>
        toUTCDate(v.createdAt).getTime() < timestamp.getTime() ||
        (toUTCDate(v.createdAt).getTime() === timestamp.getTime() && v.id < id),
    )
    if (startIdx === -1) startIdx = sorted.length
  }

  const page = sorted.slice(startIdx, startIdx + safeLimit + 1)
  const hasNextPage = page.length > safeLimit
  const items = page.slice(0, safeLimit)
  const last = items[items.length - 1]
  const nextCursor =
    hasNextPage && last ? encodeCursor(toUTCDate(last.createdAt), last.id) : null

  return { vaults: items, nextCursor, hasNextPage }
}

analyticsRouter.get('/overview', authenticateApiKey([ApiScope.ReadAnalytics]), async (req, res) => {
  try {
    const orgId = req.apiKeyAuth?.orgId
    const userId = req.apiKeyAuth?.userId

    if (orgId) {
      const payload = await getOrSet(
        'analytics:overview',
        ANALYTICS_CACHE_TTL_SECONDS,
        async () => {
          const snapshot = await renderOrgAnalyticsSnapshot(orgId)
          return {
            orgId: snapshot.orgId,
            totalVaults: snapshot.totalVaults,
            activeVaults: snapshot.activeVaults,
            completedVaults: snapshot.completedVaults,
            failedVaults: snapshot.failedVaults,
            totalLockedCapital: snapshot.totalLockedCapital,
            successRate: snapshot.successRate,
            totalMilestones: snapshot.totalMilestones,
            completedMilestones: snapshot.completedMilestones,
            generatedAt: snapshot.snapshotAt,
          }
        },
        orgId,
      )
      res.status(200).json(payload)
      return
    }

    if (userId) {
      const payload = await getOrSet(
        `analytics:overview:user:${userId}`,
        ANALYTICS_CACHE_TTL_SECONDS,
        async () => {
          const userVaults = await listVaults({ actor: { userId, role: UserRole.USER } })
          let activeVaults = 0
          let completedVaults = 0
          let failedVaults = 0
          let totalLocked = 0
          for (const v of userVaults) {
            if (v.status === 'active') {
              activeVaults += 1
              totalLocked += Number(v.amount ?? '0')
            } else if (v.status === 'completed') {
              completedVaults += 1
            } else if (v.status === 'failed') {
              failedVaults += 1
            }
          }
          const resolved = completedVaults + failedVaults
          const successRate = resolved > 0 ? completedVaults / resolved : 0
          return {
            totalVaults: userVaults.length,
            activeVaults,
            completedVaults,
            failedVaults,
            totalLockedCapital: totalLocked.toString(),
            successRate,
            generatedAt: utcNow(),
          }
        },
      )
      res.status(200).json(payload)
      return
    }

    res.status(200).json({
      totalVaults: 0,
      activeVaults: 0,
      completedVaults: 0,
      failedVaults: 0,
      totalLockedCapital: '0',
      successRate: 0,
      generatedAt: utcNow(),
    })
  } catch (error) {
    console.error('Failed to load analytics overview', error)
    res.status(500).json({ error: 'Failed to load analytics overview.' })
  }
})

analyticsRouter.get('/vaults', authenticateApiKey([ApiScope.ReadVaults]), async (req, res) => {
  try {
    const orgId = req.apiKeyAuth?.orgId
    const userId = req.apiKeyAuth?.userId
    const rawLimit = Number(req.query.limit)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 100) : 20
    const cursor = typeof req.query.cursor === 'string' && req.query.cursor ? req.query.cursor : undefined

    const cacheScope = orgId ?? (userId ? `user:${userId}` : undefined)
    const cacheKey = `analytics:vaults:${limit}:${cursor ?? 'first'}`

    const payload = await getOrSet(
      cacheKey,
      ANALYTICS_CACHE_TTL_SECONDS,
      async () => {
        const page = orgId
          ? await listVaultsByOrg(orgId, limit, cursor)
          : userId
            ? paginateUserVaults(
                await listVaults({ actor: { userId, role: UserRole.USER } }),
                limit,
                cursor,
              )
            : { vaults: [], nextCursor: null, hasNextPage: false }

        const loader = createAnalyticsBatchLoader()
        const milestoneMap = await loader.loadMilestones(page.vaults.map((v) => v.id))

        const vaults = page.vaults.map((vault) =>
          getVaultPerformance(vault, milestoneMap.get(vault.id) ?? null),
        )

        return {
          vaults,
          nextCursor: page.nextCursor,
          hasNextPage: page.hasNextPage,
          generatedAt: utcNow(),
        }
      },
      cacheScope,
    )

    res.status(200).json(payload)
  } catch (error) {
    console.error('Failed to load vault analytics list', error)
    res.status(500).json({ error: 'Failed to load vault analytics.' })
  }
})

analyticsRouter.get('/vaults/:id', authenticate, requireValidVaultId, requireVaultReadAccess, async (_req, res) => {
  try {
    const vault = res.locals.vault as PersistedVault
    const orgId = vault.orgId ?? vault.organization_id

    const payload = await getOrSet(
      `analytics:vault:${vault.id}`,
      ANALYTICS_CACHE_TTL_SECONDS,
      async () => {
        const loader = createAnalyticsBatchLoader()
        const milestoneMap = await loader.loadMilestones([vault.id])
        const metrics = getVaultPerformance(vault, milestoneMap.get(vault.id) ?? null)
        return {
          ...metrics,
          generatedAt: utcNow(),
        }
      },
      orgId,
    )

    res.status(200).json(payload)
  } catch (error) {
    console.error('Failed to load vault analytics', error)
    res.status(500).json({ error: 'Failed to load vault analytics.' })
  }
})

analyticsRouter.get('/milestones/trends', authenticateApiKey([ApiScope.ReadAnalytics]), async (req, res) => {
  const from = parseIsoDate(req.query.from)
  const to = parseIsoDate(req.query.to)
  const groupBy = req.query.groupBy === 'week' ? 'week' : 'day'

  if (!from || !to) {
    logAnalyticsEvent('analytics.milestones_trends.invalid_query', {
      reason: 'invalid_date_range',
      hasFrom: Boolean(req.query.from),
      hasTo: Boolean(req.query.to),
    })
    res.status(400).json({ error: '`from` and `to` must be valid ISO-8601 timestamps.' })
    return
  }

  if (from.getTime() > to.getTime()) {
    logAnalyticsEvent('analytics.milestones_trends.invalid_query', {
      reason: 'from_after_to',
      groupBy,
    })
    res.status(400).json({ error: '`from` must be less than or equal to `to`.' })
    return
  }

  const events = await milestoneService.listMilestoneEvents({
    from: from.toISOString(),
    to: to.toISOString(),
  })

  const buckets = buildTrendBuckets(from, to, groupBy, events)

  logAnalyticsEvent('analytics.milestones_trends.generated', {
    groupBy,
    bucketCount: buckets.length,
    eventCount: events.length,
  })

  res.status(200).json({
    from: from.toISOString(),
    to: to.toISOString(),
    groupBy,
    buckets,
  })
})

analyticsRouter.get('/behavior', authenticateApiKey([ApiScope.ReadAnalytics]), async (req, res) => {
  const userId = typeof req.query.userId === 'string' ? req.query.userId.trim() : ''
  const baseScorePerSuccess = Number(req.query.baseScorePerSuccess ?? 10)
  const penaltyPerFailure = Number(req.query.penaltyPerFailure ?? 5)
  const from = parseIsoDate(req.query.from)
  const to = parseIsoDate(req.query.to)

  if (!userId) {
    logAnalyticsEvent('analytics.behavior.invalid_query', {
      reason: 'missing_user_id',
    })
    res.status(400).json({ error: '`userId` is required.' })
    return
  }

  if (!Number.isFinite(baseScorePerSuccess) || !Number.isFinite(penaltyPerFailure)) {
    logAnalyticsEvent('analytics.behavior.invalid_query', {
      reason: 'invalid_score_modifiers',
    })
    res.status(400).json({ error: 'Score modifiers must be valid numbers.' })
    return
  }

  if ((req.query.from && !from) || (req.query.to && !to)) {
    logAnalyticsEvent('analytics.behavior.invalid_query', {
      reason: 'invalid_date_filter',
    })
    res.status(400).json({ error: '`from` and `to` must be valid ISO-8601 timestamps when provided.' })
    return
  }

  if (from && to && from.getTime() > to.getTime()) {
    logAnalyticsEvent('analytics.behavior.invalid_query', {
      reason: 'from_after_to',
    })
    res.status(400).json({ error: '`from` must be less than or equal to `to`.' })
    return
  }

  const events = await milestoneService.listMilestoneEvents({
    userId,
    from: from?.toISOString(),
    to: to?.toISOString(),
  })

  const successes = events.filter((event) => event.status === 'success').length
  const failures = events.length - successes
  const behaviorScore = successes * baseScorePerSuccess - failures * penaltyPerFailure

  logAnalyticsEvent('analytics.behavior.generated', {
    eventCount: events.length,
    successes,
    failures,
  })

  res.status(200).json({
    userId,
    successes,
    failures,
    behaviorScore,
    evaluatedFrom: from?.toISOString() ?? null,
    evaluatedTo: to?.toISOString() ?? null,
  })
})
