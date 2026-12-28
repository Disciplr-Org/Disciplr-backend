import { randomUUID } from 'node:crypto'
import { Router, type NextFunction, type Response } from 'express'
import { authenticate, type AuthenticatedRequest } from '../middleware/auth.js'
import { AppError } from '../middleware/errorHandler.js'
import { requireOrgAccess } from '../middleware/orgAuth.js'
import { formatValidationError } from '../lib/validation.js'
import { redact } from '../middleware/privacy-logger.js'
import { decodeCursor, encodeCursor } from '../utils/pagination.js'
import type { WebhookDeliveryAttempt } from '../repositories/webhookSubscriberRepository.js'
import { createAuditLog } from '../lib/audit-logs.js'
import { webhookCreateSchema, webhookRotateSchema, webhookUpdateSchema } from '../types/webhook.js'
import {
  addSubscriber,
  listSubscribers,
  listDeliveryAttempts,
  removeSubscriberForOrg,
  rotateSubscriberSecret,
  updateSubscriber,
  isUrlAllowedForOrg,
} from '../services/webhooks.js'

/**
 * Subscriber ids are server-generated UUIDs. Route params must match this
 * shape at the boundary so garbage ids are rejected with 400 before any store
 * query (no wasted lookups, no injection into downstream string matching).
 */
const WEBHOOK_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Rejects a malformed `:id` route parameter (missing or non-UUID) with 400.
 */
const validateWebhookIdParam = (id: string | undefined, next: NextFunction): id is string => {
  if (typeof id !== 'string' || !WEBHOOK_ID_PATTERN.test(id)) {
    next(AppError.validation('Invalid webhook subscription id', { field: 'id' }))
    return false
  }
  return true
}

const serializeSubscription = (subscription: { id: string; url: string; events: string[]; active: boolean; orgId?: string; createdAt: string }) => ({
  id: subscription.id,
  url: subscription.url,
  events: subscription.events,
  active: subscription.active,
  orgId: subscription.orgId,
  createdAt: subscription.createdAt,
})

const MAX_DELIVERY_ERROR_LENGTH = 500
const DEFAULT_DELIVERY_LIMIT = 25
const MAX_DELIVERY_LIMIT = 100

const serializeDeliveryAttempt = (attempt: WebhookDeliveryAttempt) => ({
  id: attempt.id,
  eventId: attempt.eventId,
  eventType: attempt.eventType,
  statusCode: attempt.statusCode,
  success: attempt.success,
  latencyMs: attempt.latencyMs,
  // Redact before truncating so the 500-char cap holds after masking expands values.
  error: attempt.error === null
    ? null
    : redact(attempt.error).slice(0, MAX_DELIVERY_ERROR_LENGTH),
  attemptNumber: attempt.attemptNumber,
  attemptedAt: attempt.attemptedAt,
})

const parseDeliveryLimit = (raw: unknown): number => {
  if (raw === undefined) return DEFAULT_DELIVERY_LIMIT
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw AppError.validation('limit must be an integer between 1 and 100', { field: 'limit' })
  }
  const limit = Number(raw)
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DELIVERY_LIMIT) {
    throw AppError.validation('limit must be an integer between 1 and 100', { field: 'limit' })
  }
  return limit
}

const parseDeliverySuccess = (raw: unknown): boolean | undefined => {
  if (raw === undefined) return undefined
  if (raw === 'true') return true
  if (raw === 'false') return false
  throw AppError.validation('success must be true or false', { field: 'success' })
}

const parseDeliveryEventType = (raw: unknown): string | undefined => {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || raw.trim() === '' || raw.length > 128) {
    throw AppError.validation('eventType must be a non-empty string of at most 128 characters', { field: 'eventType' })
  }
  return raw
}

const parseDeliveryCursor = (raw: unknown): { attemptedAt: Date; id: string } | undefined => {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || raw === '') {
    throw AppError.validation('Invalid cursor', { field: 'cursor' })
  }
  try {
    const { timestamp, id } = decodeCursor(raw)
    return { attemptedAt: timestamp, id }
  } catch {
    throw AppError.validation('Invalid cursor', { field: 'cursor' })
  }
}

export const webhookRouter = Router()

webhookRouter.use(authenticate)

webhookRouter.post(
  '/',
  requireOrgAccess('owner', 'admin', 'member'),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const parseResult = webhookCreateSchema.safeParse(req.body)
      if (!parseResult.success) {
        return next(AppError.validation('Invalid request payload', formatValidationError(parseResult.error)))
      }

      const { url, events, active } = parseResult.data
      const orgId = req.query.orgId as string | undefined
      if (!orgId) {
        return next(AppError.badRequest('orgId is required'))
      }

      const egress = await isUrlAllowedForOrg(orgId, url)
      if (!egress.allowed) {
        return next(AppError.validation(egress.reason ?? 'Webhook URL not permitted', { field: 'url' }))
      }

      const secret = randomUUID().replace(/-/g, '')
      const subscription = await addSubscriber(orgId, url, secret, events, { active })

      return res.status(201).json({
        secret,
        subscription: {
          id: subscription.id,
          url: subscription.url,
          events: subscription.events,
          active: subscription.active,
          orgId: subscription.orgId,
          createdAt: subscription.createdAt,
        },
      })
    } catch (error) {
      return next(error)
    }
  },
)

webhookRouter.get(
  '/',
  requireOrgAccess('owner', 'admin', 'member'),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const orgId = req.query.orgId as string | undefined
      if (!orgId) {
        return next(AppError.badRequest('orgId is required'))
      }

      const subscriptions = (await listSubscribers(orgId)).map((subscription) => serializeSubscription(subscription))
      return res.json({ subscriptions })
    } catch (error) {
      return next(error)
    }
  },
)

webhookRouter.get(
  '/:id',
  requireOrgAccess('owner', 'admin', 'member'),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      if (!validateWebhookIdParam(req.params.id, next)) return

      const orgId = req.query.orgId as string | undefined
      if (!orgId) {
        return next(AppError.badRequest('orgId is required'))
      }

      const subs = await listSubscribers(orgId)
      const subscription = subs.find((item) => item.id === req.params.id)
      if (!subscription) {
        return next(AppError.notFound('Webhook subscription not found'))
      }

      return res.json({ subscription: serializeSubscription(subscription) })
    } catch (error) {
      return next(error)
    }
  },
)

webhookRouter.get(
  '/:id/deliveries',
  requireOrgAccess('owner', 'admin', 'member'),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      if (!validateWebhookIdParam(req.params.id, next)) return

      const orgId = req.query.orgId as string | undefined
      if (!orgId) {
        return next(AppError.badRequest('orgId is required'))
      }

      const limit = parseDeliveryLimit(req.query.limit)
      const cursor = parseDeliveryCursor(req.query.cursor)
      const success = parseDeliverySuccess(req.query.success)
      const eventType = parseDeliveryEventType(req.query.eventType)

      // Same org scoping as GET /:id: a subscriber owned by another org is a 404.
      const subs = await listSubscribers(orgId)
      const subscription = subs.find((item) => item.id === req.params.id)
      if (!subscription) {
        return next(AppError.notFound('Webhook subscription not found'))
      }

      const { attempts, hasMore } = await listDeliveryAttempts(req.params.id, {
        limit,
        cursor,
        success,
        eventType,
      })

      const deliveries = attempts.map(serializeDeliveryAttempt)
      const last = attempts[attempts.length - 1]
      const nextCursor = hasMore && last
        ? encodeCursor(new Date(last.attemptedAt), last.id)
        : null

      return res.json({ deliveries, nextCursor })
    } catch (error) {
      return next(error)
    }
  },
)

webhookRouter.patch(
  '/:id',
  requireOrgAccess('owner', 'admin', 'member'),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      if (!validateWebhookIdParam(req.params.id, next)) return

      const parseResult = webhookUpdateSchema.safeParse(req.body)
      if (!parseResult.success) {
        return next(AppError.validation('Invalid request payload', formatValidationError(parseResult.error)))
      }

      const orgId = req.query.orgId as string | undefined
      if (!orgId) {
        return next(AppError.badRequest('orgId is required'))
      }

      const patch = parseResult.data
      if (patch.url !== undefined) {
        const egress = await isUrlAllowedForOrg(orgId, patch.url)
        if (!egress.allowed) {
          return next(AppError.validation(egress.reason ?? 'Webhook URL not permitted', { field: 'url' }))
        }
      }

      let existing: { url: string; events: string[]; active: boolean } | undefined
      try {
        const subscriptions = await listSubscribers(orgId)
        if (Array.isArray(subscriptions)) {
          existing = subscriptions.find((item) => item.id === req.params.id)
        }
      } catch {
        existing = undefined
      }

      const updated = await updateSubscriber(orgId, req.params.id, patch)
      if (!updated) {
        return next(AppError.notFound('Webhook subscription not found'))
      }

      const changedFields: string[] = []
      if (patch.url !== undefined && (!existing || existing.url !== patch.url)) {
        changedFields.push('url')
      }
      if (
        patch.events !== undefined &&
        (!existing || JSON.stringify(existing.events) !== JSON.stringify(patch.events))
      ) {
        changedFields.push('events')
      }
      if (patch.active !== undefined && (!existing || existing.active !== patch.active)) {
        changedFields.push('active')
      }

      try {
        await createAuditLog({
          actor_user_id: req.user?.userId ?? 'system',
          organization_id: orgId,
          action: 'webhook.subscription.updated',
          target_type: 'webhook_subscriber',
          target_id: req.params.id,
          metadata: {
            organizationId: orgId,
            changedFields,
          },
        })
      } catch (err) {
        console.error('Failed to write audit log:', err)
      }

      return res.json({ subscription: serializeSubscription(updated) })
    } catch (error) {
      if (error instanceof Error && /webhook url not (permitted|on egress allowlist)/i.test(error.message)) {
        return next(AppError.validation(error.message, { field: 'url' }))
      }
      return next(error)
    }
  },
)

webhookRouter.post(
  '/:id/rotate-secret',
  requireOrgAccess('owner', 'admin', 'member'),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      if (!validateWebhookIdParam(req.params.id, next)) return

      const parseResult = webhookRotateSchema.safeParse(req.body)
      if (!parseResult.success) {
        return next(AppError.validation('Invalid request payload', formatValidationError(parseResult.error)))
      }

      const orgId = req.query.orgId as string | undefined
      if (!orgId) {
        return next(AppError.badRequest('orgId is required'))
      }

      const subs = await listSubscribers(orgId)
      const subscription = subs.find((item) => item.id === req.params.id)
      if (!subscription) {
        return next(AppError.notFound('Webhook subscription not found'))
      }

      const secret = randomUUID().replace(/-/g, '')
      const updated = await rotateSubscriberSecret(req.params.id, orgId, secret)
      if (!updated) {
        return next(AppError.notFound('Webhook subscription not found'))
      }

      return res.json({ secret, subscription: serializeSubscription(updated) })
    } catch (error) {
      return next(error)
    }
  },
)

webhookRouter.delete(
  '/:id',
  requireOrgAccess('owner', 'admin', 'member'),
  async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      if (!validateWebhookIdParam(req.params.id, next)) return

      const orgId = req.query.orgId as string | undefined
      if (!orgId) {
        return next(AppError.badRequest('orgId is required'))
      }

      // Ownership is enforced server-side: only a subscriber that belongs to
      // the caller's organization can be deleted. A member of org A attempting
      // to delete a subscriber owned by org B gets a non-committal 404.
      const deleted = await removeSubscriberForOrg(req.params.id, orgId)
      if (!deleted) {
        return next(AppError.notFound('Webhook subscription not found'))
      }

      return res.json({ deleted: true })
    } catch (error) {
      return next(error)
    }
  },
)

export default webhookRouter
