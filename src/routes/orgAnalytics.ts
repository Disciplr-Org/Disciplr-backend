import { Router, type Request, type Response, type NextFunction } from 'express'
import { authenticate } from '../middleware/auth.js'
import { requireOrgAccess, requireOrgRole } from '../middleware/orgAuth.js'
import { orgAnalyticsRateLimiter } from '../middleware/rateLimiter.js'
import { getOrgRiskAnalytics } from '../services/analytics.service.js'
import {
  getOrgAnalytics,
  listOrgVaultsForRiskAnalytics,
} from '../services/orgAnalytics.js'
import { getCohortRetention } from '../services/cohortRetention.js'
import { getTeamRollup } from '../services/team.js'
import { getOrgReports } from '../services/analyticsReports.js'
import { resolveS3Config, getExportSignedUrl } from '../services/exportS3.js'
import { parsePaginationParams } from '../utils/pagination.js'
import db from '../db/index.js'
import * as featureFlags from '../services/featureFlags.js'

export const orgAnalyticsRouter = Router()

/**
 * GET /:orgId/analytics/risk
 *
 * Risk analytics for the org: slash rate, capital at risk, vault counts.
 * Accepts optional `startDate` / `endDate` query params to scope the window.
 * Reads from the database — never from the in-memory vaults shim.
 */
orgAnalyticsRouter.get(
  '/:orgId/analytics/risk',
  authenticate,
  requireOrgAccess('owner', 'admin'),
  orgAnalyticsRateLimiter,
  async (req: Request, res: Response) => {
    const { orgId } = req.params
    const startDate =
      typeof req.query.startDate === 'string' ? req.query.startDate : undefined
    const endDate =
      typeof req.query.endDate === 'string' ? req.query.endDate : undefined

    try {
      const orgVaults = await listOrgVaultsForRiskAnalytics(orgId)
      const result = getOrgRiskAnalytics(orgId, orgVaults, { startDate, endDate })
      res.json(result)
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : 'Failed to generate risk analytics'
      res.status(400).json({ error: message })
    }
  },
)

/**
 * GET /:orgId/analytics
 *
 * Org-level vault analytics: total capital, success rate, active/completed/failed
 * counts, and a per-creator team-performance breakdown. All figures are aggregated
 * directly from Postgres — no in-memory vaults array.
 */
orgAnalyticsRouter.get(
  '/:orgId/analytics',
  authenticate,
  requireOrgAccess('owner', 'admin'),
  orgAnalyticsRateLimiter,
  async (req: Request, res: Response) => {
    const { orgId } = req.params

    try {
      const analytics = await getOrgAnalytics(orgId)
      res.json(analytics)
    } catch {
      res.status(500).json({ error: 'Failed to generate org analytics' })
    }
  },
)

/**
 * GET /:orgId/feature-flags
 *
 * Returns the organization's effective feature flags as a name -> boolean map.
 * Any member of the organization (owner, admin, member, viewer) may read them.
 */
orgAnalyticsRouter.get(
  '/:orgId/feature-flags',
  authenticate,
  requireOrgAccess('owner', 'admin', 'member', 'viewer'),
  async (req: Request, res: Response) => {
    const { orgId } = req.params

    try {
      const flags = await featureFlags.getAllFlags(orgId)
      const booleanFlags = Object.fromEntries(
        Object.entries(flags ?? {}).map(([name, value]) => [name, Boolean(value)]),
      )
      res.status(200).json(booleanFlags)
    } catch (error) {
      console.error(`Error fetching feature flags for org ${orgId}:`, error)
      res.status(500).json({ error: 'Failed to fetch feature flags' })
    }
  },
)

orgAnalyticsRouter.get(
  '/:orgId/cohort-retention',
  authenticate,
  requireOrgAccess('owner', 'admin'),
  orgAnalyticsRateLimiter,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const range = req.query.range
        ? parseInt(req.query.range as string, 10)
        : undefined

      const data = await getCohortRetention(db, range)

      return res.status(200).json({
        success: true,
        orgId: req.params.orgId,
        data,
      })
    } catch (error) {
      next(error)
    }
  },
)

orgAnalyticsRouter.get(
  '/:orgId/teams/rollup',
  authenticate,
  requireOrgRole(['owner', 'admin']),
  orgAnalyticsRateLimiter,
  async (req: Request, res: Response) => {
    const { orgId } = req.params

    try {
      const rollup = await getTeamRollup(orgId)
      res.json(rollup)
    } catch {
      res.status(500).json({ error: 'Failed to generate team rollup' })
    }
  },
)

/**
 * GET /:orgId/analytics/reports
 *
 * List all point-in-time analytics reports for the org. Each entry includes a
 * signed, expiring download URL when S3 is configured, or a local download path
 * otherwise. Paginated; newest reports appear first. Access is restricted to
 * owner/admin members of the org (strict per-org isolation).
 */
orgAnalyticsRouter.get(
  '/:orgId/analytics/reports',
  authenticate,
  requireOrgAccess('owner', 'admin'),
  orgAnalyticsRateLimiter,
  async (req: Request, res: Response) => {
    const { orgId } = req.params
    const pagination = parsePaginationParams(req)
    const s3Config = resolveS3Config()

    const offset = (pagination.page - 1) * pagination.pageSize
    const { data: reports, total } = await getOrgReports(orgId, {
      limit: pagination.pageSize,
      offset,
    })
    const totalPages = Math.ceil(total / pagination.pageSize)
    const paginated = {
      data: reports,
      pagination: {
        ...pagination,
        total,
        totalPages,
        hasNext: pagination.page < totalPages,
        hasPrev: pagination.page > 1,
      },
    }

    const items = await Promise.all(
      paginated.data.map(async (r) => {
        let downloadUrl: string | null = null
        if (r.s3Key && s3Config) {
          try {
            downloadUrl = await getExportSignedUrl(s3Config, r.s3Key)
          } catch {
            // signed URL generation failure is non-fatal; return null
          }
        } else if (r.localBuffer) {
          downloadUrl = `/api/orgs/${orgId}/analytics/reports/${r.id}/download`
        }

        return {
          id: r.id,
          orgId: r.orgId,
          snapshotAt: r.snapshotAt,
          createdAt: r.createdAt,
          sizeBytes: r.sizeBytes,
          downloadUrl,
        }
      }),
    )

    res.json({ ...paginated, data: items })
  },
)
