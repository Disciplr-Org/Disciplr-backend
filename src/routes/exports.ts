import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import type { BackgroundJobSystem } from '../jobs/system.js'
import { authenticate, requireAdmin, verifyDownloadToken, type AuthenticatedRequest } from '../middleware/auth.js'
import { requireScopes } from '../middleware/apiKeyAuth.js'
import { ApiScope } from '../types/auth.js'
import {
  enqueueExportJob,
  getJob,
  getDlqDepth,
  getDlqEntries,
  getDlqEntry,
  isExportIdempotencyConflictError,
  requeueDlqEntry,
  type ExportFormat,
  type ExportJob,
  type ExportScope,
  ALLOWED_COLUMNS,
} from '../services/exportQueue.js'
import { checkAndIncrementExportQuota } from '../services/exportQuota.js'
import { getEnv } from '../config/index.js'
import { resolveS3Config, getExportSignedUrl } from '../services/exportS3.js'
import { createAuditLog } from '../lib/audit-logs.js'
import { resolveEffectiveOrgRole } from '../services/membership.js'

/**
 * Derive the org identifier used for quota and access-control decisions.
 *
 * SECURITY: orgId MUST come only from the verified JWT payload populated by the
 * `authenticate` middleware. Never read orgId from `req.query`, `req.headers`,
 * or any other client-supplied input — those values are attacker-controlled and
 * carry no membership verification.
 */
const resolveOrgId = (req: AuthenticatedRequest): string =>
  // The current JWTPayload type does not carry an orgId claim, so we always
  // fall back to the authenticated userId as the quota-accounting key.
  // If a future JWT version adds a verified orgId claim, it should be
  // added to JWTPayload and read from req.user.orgId (no cast required).
  req.user!.userId

const enforceExportQuota = async (
  req: AuthenticatedRequest,
  res: Response,
): Promise<boolean> => {
  const orgId = resolveOrgId(req)
  const result = await checkAndIncrementExportQuota(orgId, getEnv().EXPORT_DAILY_QUOTA_LIMIT)
  if (!result.allowed) {
    res.setHeader('Retry-After', String(result.retryAfter))
    res.status(429).json({
      error: 'Export quota exceeded. Try again tomorrow.',
      retryAfter: result.retryAfter,
    })
    return false
  }
  return true
}

type ParseOptionsResult = {
  format: ExportFormat
  scope: ExportScope
  columns?: Partial<Record<keyof typeof ALLOWED_COLUMNS, string[]>>
}

const negotiateFormat = (req: AuthenticatedRequest, queryFormat?: string): ExportFormat => {
  const normalizedQueryFormat = queryFormat?.toLowerCase()
  if (normalizedQueryFormat && ['csv', 'json', 'ndjson'].includes(normalizedQueryFormat)) {
    return normalizedQueryFormat as ExportFormat
  }

  const acceptHeader = req.headers.accept
  if (acceptHeader) {
    if (acceptHeader.includes('text/csv')) return 'csv'
    if (acceptHeader.includes('application/x-ndjson')) return 'ndjson'
    if (acceptHeader.includes('application/json')) return 'json'
  }

  return 'json'
}

const exportMimeType = (format: ExportFormat): string =>
  format === 'csv'
    ? 'text/csv; charset=utf-8'
    : format === 'json'
    ? 'application/json; charset=utf-8'
    : 'application/x-ndjson'

const JobIdSchema = z.string().min(1).max(255)
const TokenSchema = z.string().min(1).max(2048)
const IdempotencyKeySchema = z.string().min(1).max(255).optional()
const TargetUserIdSchema = z.string().min(1).max(255).optional()

export function createExportRouter(jobSystem: BackgroundJobSystem): Router {
  const router = Router()

  const parseOptions = (req: AuthenticatedRequest): ParseOptionsResult | null => {
    const formatStr = typeof req.query.format === 'string' ? req.query.format : undefined
    const format = negotiateFormat(req, formatStr)
    const scopeStr = typeof req.query.scope === 'string' ? req.query.scope : 'all'

    const ScopeSchema = z.enum(['vaults', 'transactions', 'analytics', 'all'])
    const scopeParse = ScopeSchema.safeParse(scopeStr)
    if (!scopeParse.success) {
      return null
    }
    const scope = scopeParse.data

    const result: ParseOptionsResult = {
      format,
      scope,
    }

    const columnsParam = req.query.columns
    if (columnsParam) {
      try {
        const parsedColumns: unknown = typeof columnsParam === 'string'
          ? JSON.parse(columnsParam)
          : columnsParam
        
        const ColumnsSchema = z.record(z.string(), z.array(z.string()))
        const colsParse = ColumnsSchema.safeParse(parsedColumns)
        if (!colsParse.success) {
          return null
        }
        
        result.columns = {}

        for (const [section, cols] of Object.entries(colsParse.data) as [string, string[]][]) {
          const allowed = ALLOWED_COLUMNS[section as keyof typeof ALLOWED_COLUMNS]
          if (!allowed) {
            return null
          }

          if (!cols.every((col: string) => allowed.includes(col))) {
            return null
          }
          result.columns[section as keyof typeof ALLOWED_COLUMNS] = cols as string[]
        }
      } catch {
        return null
      }
    }

    return result
  }

  const buildAcceptedResponse = (jobId: string) => ({
    jobId,
    statusUrl: `/api/exports/status/${jobId}`,
    pollIntervalMs: 1000,
  })

  const recordExportDownloadAudit = async (
    actorUserId: string,
    organizationId: string | undefined,
    job: ExportJob,
  ): Promise<void> => {
    try {
      await createAuditLog({
        actor_user_id: actorUserId,
        organization_id: organizationId,
        action: 'export.download',
        target_type: 'export_job',
        target_id: job.id,
        metadata: {
          jobId: job.id,
          format: job.format,
          scope: job.scope,
          storage: job.s3Key ? 's3' : 'local',
        },
      })
    } catch (err) {
      console.warn('Failed to record audit log for export download:', err)
    }
  }

  const sendExport = async (res: Response, job: ExportJob, req: Request): Promise<void> => {
    const s3Config = resolveS3Config()
    if (s3Config && job.s3Key) {
      const shortTtlSeconds = Number.parseInt(process.env.EXPORT_SIGNED_URL_SHORT_TTL_S ?? '60', 10)
      const signedUrl = await getExportSignedUrl(s3Config, job.s3Key, shortTtlSeconds)
      if (req.headers?.accept?.includes('application/json') || req.query?.redirect === 'false') {
        res.json({ downloadUrl: signedUrl, expiresInSeconds: shortTtlSeconds })
        return
      }
      res.redirect(302, signedUrl)
      return
    }

    if (!job.result) {
      res.status(404).json({ error: 'Export result data unavailable' })
      return
    }

    res.setHeader('Content-Type', exportMimeType(job.format))
    res.setHeader('Content-Disposition', `attachment; filename="${job.filename ?? 'export'}"`)
    res.setHeader('Content-Length', job.result.length)
    res.send(job.result)
  }

  router.post('/me', authenticate, requireScopes(ApiScope.ReadAnalytics, ApiScope.ReadVaults), async (req: AuthenticatedRequest, res: Response) => {
    const options = parseOptions(req)
    if (!options) {
      res.status(400).json({ error: 'Invalid format, scope, or columns parameter' })
      return
    }

    const idemParse = IdempotencyKeySchema.safeParse(req.header('idempotency-key'))
    if (!idemParse.success) {
      res.status(400).json({ error: 'Invalid idempotency-key header' })
      return
    }

    if (!await enforceExportQuota(req, res)) return

    try {
      const job = await enqueueExportJob(jobSystem, {
        userId: req.user!.userId,
        orgId: resolveOrgId(req),
        isAdmin: false,
        scope: options.scope,
        format: options.format,
        columns: options.columns,
        idempotencyKey: idemParse.data,
      })

      res.status(202).json(buildAcceptedResponse(job.id))
    } catch (error) {
      if (isExportIdempotencyConflictError(error)) {
        res.status(409).json({ error: error.message })
        return
      }

      const message = error instanceof Error ? error.message : 'Failed to enqueue export job'
      res.status(500).json({ error: message })
    }
  })

  router.post('/admin', authenticate, requireAdmin, requireScopes(ApiScope.ReadAnalytics, ApiScope.ReadVaults), async (req: AuthenticatedRequest, res: Response) => {
    const options = parseOptions(req)
    if (!options) {
      res.status(400).json({ error: 'Invalid format, scope, or columns parameter' })
      return
    }

    const idemParse = IdempotencyKeySchema.safeParse(req.header('idempotency-key'))
    if (!idemParse.success) {
      res.status(400).json({ error: 'Invalid idempotency-key header' })
      return
    }

    const targetUserParse = TargetUserIdSchema.safeParse(req.query.targetUserId)
    if (!targetUserParse.success) {
      res.status(400).json({ error: 'Invalid targetUserId parameter' })
      return
    }

    if (!await enforceExportQuota(req, res)) return

    const targetUserId = targetUserParse.data

    try {
      const job = await enqueueExportJob(jobSystem, {
        userId: req.user!.userId,
        orgId: resolveOrgId(req),
        isAdmin: true,
        targetUserId,
        scope: options.scope,
        format: options.format,
        columns: options.columns,
        idempotencyKey: idemParse.data,
      })

      res.status(202).json(buildAcceptedResponse(job.id))
    } catch (error) {
      if (isExportIdempotencyConflictError(error)) {
        res.status(409).json({ error: error.message })
        return
      }

      const message = error instanceof Error ? error.message : 'Failed to enqueue export job'
      res.status(500).json({ error: message })
    }
  })

  const toPublicDlqEntry = (entry: Awaited<ReturnType<typeof getDlqEntry>>) => {
    if (!entry) return entry
    const { sanitisedContext } = entry
    return {
      jobId: entry.jobId,
      jobType: entry.jobType,
      failureReason: entry.failureReason,
      errorMessage: entry.errorMessage,
      attemptCount: entry.attemptCount,
      failedAt: entry.failedAt,
      userToken: typeof sanitisedContext?.requesterUserToken === 'string' ? sanitisedContext.requesterUserToken : undefined,
      targetUserToken: typeof sanitisedContext?.targetUserToken === 'string' ? sanitisedContext.targetUserToken : undefined,
      scope: typeof sanitisedContext?.scope === 'string' ? sanitisedContext.scope : undefined,
      format: typeof sanitisedContext?.format === 'string' ? sanitisedContext.format : undefined,
    }
  }

  router.get('/admin/dlq', authenticate, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const rawLimit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 100
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 100
    const [entries, depth] = await Promise.all([getDlqEntries(), getDlqDepth()])
    res.json({
      depth,
      entries: entries.slice(0, limit).map((entry) => toPublicDlqEntry(entry)),
    })
  })

  router.get('/admin/dlq/:jobId', authenticate, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const parseResult = JobIdSchema.safeParse(req.params.jobId)
    if (!parseResult.success) {
      res.status(400).json({ error: 'Invalid jobId parameter' })
      return
    }
    const entry = await getDlqEntry(parseResult.data)
    if (!entry) {
      res.status(404).json({ error: 'DLQ entry not found' })
      return
    }
    res.json({ entry: toPublicDlqEntry(entry) })
  })

  router.post('/admin/dlq/:jobId/requeue', authenticate, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const parseResult = JobIdSchema.safeParse(req.params.jobId)
    if (!parseResult.success) {
      res.status(400).json({ error: 'Invalid jobId parameter' })
      return
    }

    const jobId = parseResult.data
    const [entry, job] = await Promise.all([getDlqEntry(jobId), getJob(jobId)])
    if (!entry || !job) {
      res.status(404).json({ error: 'DLQ entry not found' })
      return
    }

    if (job.status === 'pending' || job.status === 'running' || job.status === 'done') {
      res.status(409).json({ error: `Export job is already ${job.status}` })
      return
    }

    const requeued = await requeueDlqEntry(jobId)
    if (!requeued) {
      res.status(404).json({ error: 'DLQ entry not found' })
      return
    }

    jobSystem.enqueue('export.generate', { exportJobId: jobId }, { maxAttempts: Math.max(1, job.maxAttempts) })

    try {
      await createAuditLog({
        actor_user_id: req.user!.userId,
        organization_id: resolveOrgId(req) !== req.user!.userId ? resolveOrgId(req) : undefined,
        action: 'export.dlq.requeue',
        target_type: 'export_job',
        target_id: jobId,
        metadata: {
          jobId,
          jobType: entry.jobType,
          failureReason: entry.failureReason,
        },
      })
    } catch (err) {
      console.warn('Failed to record audit log for export DLQ requeue:', err)
    }

    res.status(202).json({ jobId, status: 'pending' })
  })

  router.get('/status/:jobId', authenticate, async (req: AuthenticatedRequest, res: Response) => {
    const parseResult = JobIdSchema.safeParse(req.params.jobId)
    if (!parseResult.success) {
      res.status(400).json({ error: 'Invalid jobId parameter' })
      return
    }
    const jobId = parseResult.data

    const job = await getJob(jobId)
    if (!job) {
      res.status(404).json({ error: 'Job not found' })
      return
    }

    if (req.user!.role !== 'ADMIN' && job.userId !== req.user!.userId) {
      res.status(403).json({ error: 'Access denied' })
      return
    }

    if (job.status !== 'done') {
      res.json({
        jobId: job.id,
        status: job.status,
        attempts: job.attempts,
        maxAttempts: job.maxAttempts,
        ...(job.error ? { error: job.error } : {}),
      })
      return
    }

    res.json({
      jobId: job.id,
      status: 'done',
      attempts: job.attempts,
      maxAttempts: job.maxAttempts,
      completedAt: job.completedAt,
      downloadUrl: `/api/exports/${job.id}/download`,
      expiresInSeconds: 60,
    })
  })

  router.get('/download/:token', async (req, res: Response) => {
    const parseResult = TokenSchema.safeParse(req.params.token)
    if (!parseResult.success) {
      res.status(400).json({ error: 'Invalid token parameter' })
      return
    }
    const token = parseResult.data

    const verified = verifyDownloadToken(token)
    if (!verified) {
      res.status(401).json({ error: 'Invalid or expired download token' })
      return
    }

    const job = await getJob(verified.jobId)
    if (!job || job.userId !== verified.userId || job.status !== 'done') {
      res.status(404).json({ error: 'Export not ready or not found' })
      return
    }

    await recordExportDownloadAudit(
      verified.userId,
      job.orgId && job.orgId !== verified.userId ? job.orgId : undefined,
      job,
    )

    console.info(
      JSON.stringify({
        level: 'info',
        event: 'exports.download_served',
        jobId: job.id,
        format: job.format,
        storage: job.s3Key ? 's3' : 'local',
        timestamp: new Date().toISOString(),
      }),
    )

    await sendExport(res, job, req)
  })

  router.get('/:id/download', authenticate, async (req: AuthenticatedRequest, res: Response, next) => {
    const parseResult = JobIdSchema.safeParse(req.params.id)
    if (!parseResult.success) {
      res.status(400).json({ error: 'Invalid id parameter' })
      return
    }
    const id = parseResult.data

    const job = await getJob(id)
    if (!job || job.status !== 'done') {
      res.status(404).json({ error: 'Export not ready or not found' })
      return
    }

    const callerOrgId = resolveOrgId(req)
    const jobOrgId = job.orgId ?? job.userId

    // The creator always owns their export; skip the membership lookup.
    const isCreator = job.userId === req.user!.userId
    // The org-quota key matches the job's org when jobOrgId is a real org id.
    const isOrgMatch = jobOrgId === callerOrgId

    let isOrgMemberResult = false
    if (!isCreator && !isOrgMatch) {
      // Personal exports (jobOrgId === job.userId) have no org to check.
      const isPersonal = jobOrgId === job.userId
      if (!isPersonal) {
        try {
          const role = await resolveEffectiveOrgRole(req.user!.userId, jobOrgId)
          isOrgMemberResult = role !== null
        } catch (err) {
          // A DB error must not silently grant access — propagate as 500.
          next(err)
          return
        }
      }
    }

    const isOwner = isCreator || isOrgMatch || isOrgMemberResult

    if (!isOwner && req.user!.role !== 'ADMIN') {
      res.status(403).json({ error: 'Forbidden: Cross-organization export download rejected' })
      return
    }

    await recordExportDownloadAudit(
      req.user!.userId,
      callerOrgId !== req.user!.userId ? callerOrgId : undefined,
      job,
    )

    console.info(
      JSON.stringify({
        level: 'info',
        event: 'exports.download_served',
        jobId: job.id,
        principal: req.user!.userId,
        org: callerOrgId,
        timestamp: new Date().toISOString(),
      }),
    )

    await sendExport(res, job, req)
  })

  return router
}
