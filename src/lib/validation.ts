import { z } from 'zod'
import { UserRole } from '../types/user.js'
import { hasTimezoneDesignator, isValidISO8601, parseAndNormalizeToUTC } from '../utils/timestamps.js'


export const registerSchema = z.object({
    email: z.string().email(),
    password: z.string().min(8),
    role: z.nativeEnum(UserRole).optional(),
})

export const loginSchema = z.object({
    email: z.string().email(),
    password: z.string().min(8),
})

export const refreshSchema = z.object({
    refreshToken: z.string(),
})

export const changePasswordSchema = z
    .object({
        currentPassword: z.string().min(1, 'Current password is required'),
        newPassword: z.string().min(8, 'New password must be at least 8 characters'),
    })
    .refine((data) => data.newPassword !== data.currentPassword, {
        message: 'New password must be different from current password',
        path: ['newPassword'],
    })

export const logoutSchema = z.object({
    refreshToken: z.string().min(1, 'refreshToken must be a non-empty string.').max(4096, 'refreshToken is too long.').optional(),
})

export const webauthnAssertSchema = z.object({
    nonce: z.string().uuid('nonce must be a valid UUID'),
    credentialId: z
        .string()
        .min(16, 'credentialId is too short.')
        .max(1024, 'credentialId is too long.')
        .regex(/^[A-Za-z0-9_-]+$/, 'credentialId contains invalid characters.'),
    clientDataJSON: z.string().min(1, 'clientDataJSON is required.').max(8192, 'clientDataJSON is too long.'),
    authenticatorData: z.string().min(1, 'authenticatorData is required.').max(8192, 'authenticatorData is too long.'),
    signature: z.string().min(1, 'signature is required.').max(8192, 'signature is too long.'),
})

export const userRoleUpdateSchema = z.object({
    role: z.nativeEnum(UserRole),
})

export type RegisterInput = z.infer<typeof registerSchema>
export type LoginInput = z.infer<typeof loginSchema>
export type RefreshInput = z.infer<typeof refreshSchema>
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>

export const utcTimestampSchema = z
  .string({ error: 'required' })
  .superRefine((value, ctx) => {
    if (!hasTimezoneDesignator(value)) {
      ctx.addIssue({
        code: 'custom',
        message: 'must include timezone (Z or +/-HH:MM)',
      })
      return
    }

    if (!isValidISO8601(value)) {
      ctx.addIssue({
        code: 'custom',
        message: 'must be a valid ISO 8601 timestamp',
      })
    }
  })
  .transform((value, ctx) => {
    if (!isValidISO8601(value)) {
      return z.NEVER
    }

    try {
      return parseAndNormalizeToUTC(value)
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        message: error instanceof Error ? error.message : 'Invalid ISO 8601 timestamp',
      })
      return z.NEVER
    }
  })



export const nonEmptyString = z.string().trim().min(1)

export const notificationPayloadSchema = z.object({
  recipient: nonEmptyString,
  subject: nonEmptyString,
  body: nonEmptyString,
})

export const deadlineCheckPayloadSchema = z.object({
  triggerSource: z.enum(['manual', 'scheduler', 'expiration-scheduler']),
  vaultId: z.string().optional(),
  deadlineIso: z.string().optional(),
})

export const milestoneRemindersPayloadSchema = z.object({
  leadTimesMs: z.array(z.number().int().min(0)).optional(),
  limit: z.number().int().min(1).optional(),
})

export const milestoneRemindersDigestPayloadSchema = z.object({
  leadTimesMs: z.array(z.number().int().min(0)).optional(),
  limit: z.number().int().min(1).optional(),
})

export const milestoneRemindersDeferredPayloadSchema = z.object({
  batchSize: z.number().int().min(1).optional(),
})

export const oracleCallPayloadSchema = z.object({
  oracle: nonEmptyString,
  symbol: nonEmptyString,
  requestId: z.string().optional(),
})

export const analyticsRecomputePayloadSchema = z.object({
  scope: z.enum(['global', 'vault', 'user']),
  entityId: z.string().trim().optional(),
  reason: z.string().optional(),
}).superRefine((payload, ctx) => {
  if (payload.scope === 'vault' && !payload.entityId) {
    ctx.addIssue({
      code: 'custom',
      path: ['entityId'],
      message: 'entityId is required for vault scope',
    })
  }
})

export const analyticsReportGeneratePayloadSchema = z.object({
  orgIds: z.array(z.string()).optional(),
})

export const exportGeneratePayloadSchema = z.object({
  exportJobId: nonEmptyString,
})

export const vaultReconcilePayloadSchema = z.object({
  vaultIds: z.array(z.string()).optional(),
  batchSize: z.number().int().min(1).optional(),
})

export const sessionsCleanupPayloadSchema = z.object({
  batchSize: z.number().int().min(1).optional(),
})

export const apiKeysCleanupPayloadSchema = z.object({
  batchSize: z.number().int().min(1).optional(),
})

export const retentionPurgePayloadSchema = z.object({
  organizationId: nonEmptyString,
  batchSize: z.number().int().min(1).optional(),
})

export const outboxRelayPayloadSchema = z.object({
  batchSize: z.number().int().min(1).optional(),
})

export const embeddingsReindexPayloadSchema = z.object({
  batchSize: z.number().int().min(1).optional(),
  maxBatchesPerRun: z.number().int().min(1).optional(),
})

export const savedSearchEvaluatePayloadSchema = z.object({
  searchId: z.string().optional(),
  batchSize: z.number().int().min(1).optional(),
})

export const enqueueJobSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('notification.send'),
    payload: notificationPayloadSchema,
    maxAttempts: z.number().int().min(1).max(10).optional(),
    delayMs: z.number().int().min(0).max(60000).optional(),
  }),
  z.object({
    type: z.literal('deadline.check'),
    payload: deadlineCheckPayloadSchema,
    maxAttempts: z.number().int().min(1).max(10).optional(),
    delayMs: z.number().int().min(0).max(60000).optional(),
  }),
  z.object({
    type: z.literal('milestone.reminders'),
    payload: milestoneRemindersPayloadSchema,
    maxAttempts: z.number().int().min(1).max(10).optional(),
    delayMs: z.number().int().min(0).max(60000).optional(),
  }),
  z.object({
    type: z.literal('milestone.reminders.digest'),
    payload: milestoneRemindersDigestPayloadSchema,
    maxAttempts: z.number().int().min(1).max(10).optional(),
    delayMs: z.number().int().min(0).max(60000).optional(),
  }),
  z.object({
    type: z.literal('milestone.reminders.deferred'),
    payload: milestoneRemindersDeferredPayloadSchema,
    maxAttempts: z.number().int().min(1).max(10).optional(),
    delayMs: z.number().int().min(0).max(60000).optional(),
  }),
  z.object({
    type: z.literal('oracle.call'),
    payload: oracleCallPayloadSchema,
    maxAttempts: z.number().int().min(1).max(10).optional(),
    delayMs: z.number().int().min(0).max(60000).optional(),
  }),
  z.object({
    type: z.literal('analytics.recompute'),
    payload: analyticsRecomputePayloadSchema,
    maxAttempts: z.number().int().min(1).max(10).optional(),
    delayMs: z.number().int().min(0).max(60000).optional(),
  }),
  z.object({
    type: z.literal('analytics.report.generate'),
    payload: analyticsReportGeneratePayloadSchema,
    maxAttempts: z.number().int().min(1).max(10).optional(),
    delayMs: z.number().int().min(0).max(60000).optional(),
  }),
  z.object({
    type: z.literal('export.generate'),
    payload: exportGeneratePayloadSchema,
    maxAttempts: z.number().int().min(1).max(10).optional(),
    delayMs: z.number().int().min(0).max(60000).optional(),
  }),
  z.object({
    type: z.literal('vault.reconcile'),
    payload: vaultReconcilePayloadSchema,
    maxAttempts: z.number().int().min(1).max(10).optional(),
    delayMs: z.number().int().min(0).max(60000).optional(),
  }),
  z.object({
    type: z.literal('sessions.cleanup'),
    payload: sessionsCleanupPayloadSchema,
    maxAttempts: z.number().int().min(1).max(10).optional(),
    delayMs: z.number().int().min(0).max(60000).optional(),
  }),
  z.object({
    type: z.literal('apiKeys.cleanup'),
    payload: apiKeysCleanupPayloadSchema,
    maxAttempts: z.number().int().min(1).max(10).optional(),
    delayMs: z.number().int().min(0).max(60000).optional(),
  }),
  z.object({
    type: z.literal('retention.purge'),
    payload: retentionPurgePayloadSchema,
    maxAttempts: z.number().int().min(1).max(10).optional(),
    delayMs: z.number().int().min(0).max(60000).optional(),
  }),
  z.object({
    type: z.literal('outbox.relay'),
    payload: outboxRelayPayloadSchema,
    maxAttempts: z.number().int().min(1).max(10).optional(),
    delayMs: z.number().int().min(0).max(60000).optional(),
  }),
  z.object({
    type: z.literal('embeddings.reindex'),
    payload: embeddingsReindexPayloadSchema,
    maxAttempts: z.number().int().min(1).max(10).optional(),
    delayMs: z.number().int().min(0).max(60000).optional(),
  }),
  z.object({
    type: z.literal('saved-search.evaluate'),
    payload: savedSearchEvaluatePayloadSchema,
    maxAttempts: z.number().int().min(1).max(10).optional(),
    delayMs: z.number().int().min(0).max(60000).optional(),
  }),
  z.object({
    type: z.literal('settlement.process'),
    payload: z.object({ batchSize: z.number().int().min(1).max(100).optional() }),
    maxAttempts: z.number().int().min(1).max(10).optional(),
    delayMs: z.number().int().min(0).max(60000).optional(),
  }),
])

export interface ValidationErrorField {
  path: string
  message: string
  code: string
}

export const formatIssuePath = (path: ReadonlyArray<PropertyKey>): string =>
  path
    .filter((seg): seg is string | number => typeof seg === 'string' || typeof seg === 'number')
    .reduce<string>((acc, seg, i) => {
      if (typeof seg === 'number') return `${acc}[${seg}]`
      return i === 0 ? seg : `${acc}.${seg}`
    }, '')

export const flattenZodErrors = (error: z.ZodError): ValidationErrorField[] =>
  error.issues.map((issue) => ({
    path: formatIssuePath(issue.path) || 'root',
    message: issue.message,
    code: issue.code,
  }))

export const buildValidationError = (fields: ValidationErrorField[]) => ({
  error: {
    code: 'VALIDATION_ERROR',
    message: 'Invalid request payload',
    fields,
  },
})

export const formatValidationError = (error: z.ZodError) => buildValidationError(flattenZodErrors(error))

