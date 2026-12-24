import { Router, type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { authenticate } from '../middleware/auth.js'
import { requireJson } from '../middleware/requireJson.js'
import { AppError } from '../middleware/errorHandler.js'
import { createAuditLog } from '../lib/audit-logs.js'
import { formatValidationError } from '../lib/validation.js'
import db from '../db/index.js'
import { createOrganization } from '../services/organization.js'
import { createMembership } from '../services/membership.js'
import type { Organization } from '../types/enterprise.js'

export const MAX_ORGANIZATIONS_PER_USER = 10
const MAX_METADATA_BYTES = 4 * 1024

const createOrganizationSchema = z.object({
  name: z.string().trim().min(1, 'name is required.').max(100, 'name must be at most 100 characters.'),
  slug: z
    .string()
    .regex(/^[a-z0-9](?:[a-z0-9-]{1,48}[a-z0-9])$/, 'slug must be 3-50 lowercase letters, numbers or hyphens.'),
  metadata: z
    .record(z.string(), z.unknown())
    .optional()
    .refine(
      (value) => value === undefined || Buffer.byteLength(JSON.stringify(value), 'utf8') <= MAX_METADATA_BYTES,
      'metadata must be at most 4 KB.',
    ),
})

const isUniqueViolation = (err: unknown): boolean => {
  if (!err || typeof err !== 'object') return false
  const candidate = err as {
    code?: unknown
    nativeError?: { code?: unknown }
    cause?: { code?: unknown }
  }
  return (
    candidate.code === '23505' ||
    candidate.nativeError?.code === '23505' ||
    candidate.cause?.code === '23505'
  )
}

export const organizationsRouter = Router()

organizationsRouter.post(
  '/',
  authenticate,
  requireJson,
  async (req: Request, res: Response, next: NextFunction) => {
    const parsed = createOrganizationSchema.safeParse(req.body)
    if (!parsed.success) {
      return next(AppError.validation('Invalid request payload', formatValidationError(parsed.error)))
    }

    const userId = req.user!.userId
    const { name, slug, metadata } = parsed.data

    try {
      const organization = await db.transaction(async (trx) => {
        const countRow = await trx('memberships')
          .where({ user_id: userId, role: 'owner', team_id: null })
          .count<{ count: string }>('id as count')
          .first()

        if (Number(countRow?.count ?? 0) >= MAX_ORGANIZATIONS_PER_USER) {
          throw AppError.rateLimited('Organization creation limit reached.')
        }

        const org: Organization = await createOrganization({ name, slug, metadata }, trx)
        await createMembership(
          { user_id: userId, organization_id: org.id, role: 'owner' },
          trx,
        )
        await createAuditLog(
          {
            actor_user_id: userId,
            organization_id: org.id,
            action: 'organization.created',
            target_type: 'organization',
            target_id: org.id,
            metadata: { slug: org.slug },
          },
          trx,
        )
        return org
      })

      return res.status(201).json(organization)
    } catch (err) {
      if (err instanceof AppError) {
        return next(err)
      }
      if (isUniqueViolation(err)) {
        return next(AppError.conflict('slug already taken'))
      }
      return next(err)
    }
  },
)
