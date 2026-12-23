import {
  OpenApiGeneratorV31,
  OpenAPIRegistry,
  extendZodWithOpenApi,
} from '@asteasolutions/zod-to-openapi'
import { z } from 'zod'
import { registerSchema, loginSchema } from '../lib/validation.js'
import { ApiScope } from '../types/auth.js'
import {
  apiKeyIdParamSchema,
  createApiKeySchema,
  oauthTokenRequestSchema,
} from '../lib/apiCredentialSchemas.js'
import { milestoneSchema } from '../services/vaultValidation.js'

extendZodWithOpenApi(z)

// ==================== EXPORT SCHEMAS ====================

export const ExportRequestSchema = z.object({
  format: z.enum(['csv', 'json']).openapi({ description: 'Output format for the export', example: 'json' }),
  scope: z.enum(['vaults', 'transactions', 'analytics', 'all']).openapi({ description: 'Data scope for the export', example: 'all' }),
  targetUserId: z.string().optional().openapi({ description: 'Target user ID (admin-only exports)', example: 'user_123' }),
}).openapi('ExportRequest')

export const ExportJobResponseSchema = z.object({
  jobId: z.string().openapi({ description: 'Export job identifier', example: 'job_abc123' }),
  statusUrl: z.string().openapi({ description: 'URL to poll for job status', example: '/api/exports/status/job_abc123' }),
  pollIntervalMs: z.number().openapi({ description: 'Recommended polling interval in milliseconds', example: 1000 }),
}).openapi('ExportJobResponse')

export const ExportJobStatusSchema = z.object({
  jobId: z.string().openapi({ example: 'job_abc123' }),
  status: z.enum(['pending', 'running', 'done', 'failed']).openapi({ example: 'done' }),
  attempts: z.number().openapi({ example: 1 }),
  maxAttempts: z.number().openapi({ example: 3 }),
  completedAt: z.string().datetime().optional().openapi({ example: '2026-06-02T10:00:00Z' }),
  downloadUrl: z.string().optional().openapi({ description: 'Download URL (present when status is done)', example: '/api/exports/download/token_xyz' }),
  expiresInSeconds: z.number().optional().openapi({ example: 3600 }),
  error: z.string().optional().openapi({ description: 'Error message if status is failed' }),
}).openapi('ExportJobStatus')

export const registry = new OpenAPIRegistry()

// --- Security Schemes ---
registry.registerComponent('securitySchemes', 'bearerAuth', {
  type: 'http',
  scheme: 'bearer',
  bearerFormat: 'JWT',
})

// --- Shared Schemas ---
export const PaginationCursor = registry.register('PaginationCursor', z.object({
  limit: z.number(),
  cursor: z.string().optional(),
  next_cursor: z.string().optional(),
  has_more: z.boolean(),
  count: z.number(),
}))

const ErrorEnvelope = registry.register('ErrorEnvelope', z.object({
  error: z.object({
    code: z.string().openapi({ example: 'VALIDATION_ERROR' }),
    message: z.string().openapi({ example: 'Invalid request parameters' }),
    details: z.unknown().optional(),
    requestId: z.string().optional().openapi({ example: 'req_123' }),
  }),
}))

const jsonResponse = (description: string, schema: z.ZodType) => ({
  description,
  content: { 'application/json': { schema } },
})

const VaultSchema = registry.register(
  'Vault',
  z.object({
    id: z.string().uuid(),
    creator: z.string(),
    amount: z.string(),
    status: z.enum(['active', 'completed', 'failed', 'cancelled']),
    startTimestamp: z.string().datetime(),
    endTimestamp: z.string().datetime(),
    successDestination: z.string(),
    failureDestination: z.string(),
    createdAt: z.string().datetime(),
  })
)

const MilestoneSchema = registry.register(
  'Milestone',
  z.object({
    id: z.string(),
    vaultId: z.string().uuid(),
    title: z.string(),
    description: z.string().optional(),
    status: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
)

// --- Paths ---

// Health
registry.registerPath({
  method: 'get',
  path: '/api/health',
  summary: 'Check API health',
  tags: ['Health'],
  responses: {
    200: {
      description: 'API is healthy',
      content: {
        'application/json': {
          schema: z.object({
            status: z.string().openapi({ example: 'ok' }),
            timestamp: z.string().datetime(),
            uptime: z.number(),
            service: z.string(),
            jobs: z.any(),
          }),
        },
      },
    },
  },
})

// Auth
registry.registerPath({
  method: 'post',
  path: '/api/auth/register',
  summary: 'Register a new user',
  tags: ['Auth'],
  request: {
    body: {
      content: {
        'application/json': { schema: registerSchema },
      },
    },
  },
  responses: {
    201: {
      description: 'User registered successfully',
      content: { 'application/json': { schema: z.any() } },
    },
    400: { description: 'Bad request', content: { 'application/json': { schema: z.any() } } },
  },
})

registry.registerPath({
  method: 'post',
  path: '/api/auth/login',
  summary: 'Login user',
  tags: ['Auth'],
  request: {
    body: {
      content: {
        'application/json': { schema: loginSchema },
      },
    },
  },
  responses: {
    200: {
      description: 'Login successful',
      content: { 'application/json': { schema: z.any() } },
    },
    401: { description: 'Unauthorized', content: { 'application/json': { schema: z.any() } } },
  },
})

// Vaults
registry.registerPath({
  method: 'get',
  path: '/api/vaults',
  summary: 'List vaults',
  tags: ['Vaults'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: 'Paginated list of vaults',
      content: {
        'application/json': {
          schema: z.object({
            data: z.array(VaultSchema),
            pagination: z.any(),
          }),
        },
      },
    },
  },
})

registry.registerPath({
  method: 'post',
  path: '/api/vaults',
  summary: 'Create a new vault',
  tags: ['Vaults'],
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            creator: z.string(),
            amount: z.string(),
            endTimestamp: z.string().datetime(),
            successDestination: z.string(),
            failureDestination: z.string(),
            milestones: z.array(z.object({ description: z.string() })).optional(),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      description: 'Vault created',
      content: { 'application/json': { schema: z.any() } },
    },
  },
})

// Milestones
const milestonePathParameters = [
  {
    name: 'vaultId',
    in: 'path' as const,
    required: true,
    schema: { type: 'string' as const, format: 'uuid' },
    description: 'Vault identifier',
  },
]
const milestoneIdParameter = {
  name: 'id',
  in: 'path' as const,
  required: true,
  schema: { type: 'string' as const, pattern: '^ms-[0-9]+-[a-z0-9]+$' },
  description: 'Milestone identifier',
}
const walletIdentityParameters = [
  {
    name: 'x-wallet-address',
    in: 'header' as const,
    required: true,
    schema: { type: 'string' as const, pattern: '^0x[a-fA-F0-9]{40}$' },
  },
  {
    name: 'x-network-id',
    in: 'header' as const,
    required: true,
    schema: { type: 'string' as const, enum: ['mainnet', 'testnet', 'devnet'] },
  },
]
const milestoneSecurity = [{ bearerAuth: [] }]
const MilestoneCreateRequestSchema = registry.register(
  'MilestoneCreateRequest',
  milestoneSchema.extend({
    approvalThreshold: z.number().int().positive().optional(),
  }),
)
const MilestoneRecordSchema = registry.register(
  'MilestoneRecord',
  z.object({
    id: z.string(),
    vaultId: z.string().uuid(),
    description: z.string(),
    verifierId: z.string().nullable().optional(),
    approvalThreshold: z.number().int().optional(),
    verified: z.boolean(),
    verifiedAt: z.string().nullable(),
    verifiedBy: z.string().nullable(),
    evidenceHash: z.string().nullable().optional(),
    createdAt: z.string(),
    dueDate: z.string().nullable().optional(),
    title: z.string().optional(),
    amount: z.string().optional(),
  }).passthrough(),
)
const MilestoneIdempotencySchema = z.object({
  key: z.string().nullable(),
  replayed: z.boolean(),
})
const MilestoneOperationResponseSchema = z.object({
  milestone: MilestoneRecordSchema,
  vaultCompleted: z.boolean(),
  idempotency: MilestoneIdempotencySchema,
})
const MilestoneCreateResponseSchema = MilestoneRecordSchema.extend({
  idempotency: MilestoneIdempotencySchema,
})
const MilestoneEvidenceRequestSchema = registry.register(
  'MilestoneEvidenceRequest',
  z.object({
    evidenceHash: z.string().trim().regex(/^[0-9a-f]{32,128}$/i),
  }),
)
const MilestoneApprovalRequestSchema = registry.register(
  'MilestoneApprovalRequest',
  z.object({
    approvalStatus: z.enum(['approved', 'rejected']),
  }),
)
const MilestoneApprovalProgressSchema = z.object({
  approved: z.number(),
  rejected: z.number(),
  pending: z.number(),
  required: z.number(),
  isComplete: z.boolean(),
  isRejected: z.boolean(),
  approvalPercentage: z.number(),
})
const MilestoneApprovalSchema = z.object({
  id: z.string(),
  milestoneId: z.string(),
  verifierUserId: z.string(),
  approvalStatus: z.enum(['pending', 'approved', 'rejected']),
  createdAt: z.string(),
  updatedAt: z.string(),
})
const milestoneError = jsonResponse('Request failed', ErrorEnvelope)

registry.registerPath({
  method: 'post',
  path: '/api/vaults/{vaultId}/milestones',
  operationId: 'createMilestone',
  summary: 'Create a milestone for a vault',
  description: 'Requires an authenticated vault owner and a valid wallet identity.',
  tags: ['Milestones'],
  security: milestoneSecurity,
  parameters: [...milestonePathParameters, ...walletIdentityParameters],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: MilestoneCreateRequestSchema } },
    },
  },
  responses: {
    201: jsonResponse('Milestone created', MilestoneCreateResponseSchema),
    400: milestoneError,
    401: milestoneError,
    403: milestoneError,
    404: milestoneError,
    409: milestoneError,
    500: milestoneError,
  },
})

registry.registerPath({
  method: 'get',
  path: '/api/vaults/{vaultId}/milestones',
  operationId: 'listVaultMilestones',
  summary: 'Get milestones for a vault',
  tags: ['Milestones'],
  security: milestoneSecurity,
  parameters: [
    ...milestonePathParameters,
    { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
    { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } },
  ],
  responses: {
    200: {
      description: 'List of milestones',
      content: {
        'application/json': {
          schema: z.object({ milestones: z.array(MilestoneSchema) }),
        },
      },
    },
    400: milestoneError,
    401: milestoneError,
    403: milestoneError,
    404: milestoneError,
    500: milestoneError,
  },
})

registry.registerPath({
  method: 'patch',
  path: '/api/vaults/{vaultId}/milestones/{id}/verify',
  operationId: 'verifyMilestone',
  summary: 'Verify a milestone',
  tags: ['Milestones'],
  security: milestoneSecurity,
  parameters: [...milestonePathParameters, milestoneIdParameter, ...walletIdentityParameters],
  responses: {
    200: jsonResponse('Milestone verified', MilestoneOperationResponseSchema),
    400: milestoneError,
    401: milestoneError,
    403: milestoneError,
    404: milestoneError,
    409: milestoneError,
    500: milestoneError,
  },
})

registry.registerPath({
  method: 'post',
  path: '/api/vaults/{vaultId}/milestones/{id}/validate',
  operationId: 'validateMilestone',
  summary: 'Validate a milestone with evidence',
  tags: ['Milestones'],
  security: milestoneSecurity,
  parameters: [...milestonePathParameters, milestoneIdParameter, ...walletIdentityParameters],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: MilestoneEvidenceRequestSchema } },
    },
  },
  responses: {
    200: jsonResponse('Milestone validated', MilestoneOperationResponseSchema),
    400: milestoneError,
    401: milestoneError,
    403: milestoneError,
    404: milestoneError,
    409: milestoneError,
    500: milestoneError,
  },
})

registry.registerPath({
  method: 'post',
  path: '/api/vaults/{vaultId}/milestones/{id}/approve',
  operationId: 'approveMilestone',
  summary: 'Record a verifier approval or rejection for a milestone',
  tags: ['Milestones'],
  security: milestoneSecurity,
  parameters: [...milestonePathParameters, milestoneIdParameter, ...walletIdentityParameters],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: MilestoneApprovalRequestSchema } },
    },
  },
  responses: {
    201: jsonResponse('Milestone approval recorded', z.object({
      approval: MilestoneApprovalSchema,
      approvalProgress: MilestoneApprovalProgressSchema,
      milestone: MilestoneRecordSchema,
      milestoneCompleted: z.boolean(),
      vaultCompleted: z.boolean(),
      idempotency: MilestoneIdempotencySchema,
    })),
    400: milestoneError,
    401: milestoneError,
    403: milestoneError,
    404: milestoneError,
    409: milestoneError,
    500: milestoneError,
  },
})

registry.registerPath({
  method: 'get',
  path: '/api/vaults/{vaultId}/milestones/{id}/approval-status',
  operationId: 'getMilestoneApprovalStatus',
  summary: 'Get milestone approval status',
  tags: ['Milestones'],
  security: milestoneSecurity,
  parameters: [...milestonePathParameters, milestoneIdParameter],
  responses: {
    200: jsonResponse('Milestone and approval progress', z.object({
      milestone: z.object({
        id: z.string(),
        vaultId: z.string().uuid(),
        description: z.string(),
        approvalThreshold: z.number(),
      }),
      approvalStatus: z.union([
        MilestoneApprovalProgressSchema,
        z.object({
          approvedCount: z.number(),
          approvalThreshold: z.number(),
          isApproved: z.boolean(),
          approvals: z.array(z.unknown()),
        }),
      ]),
    })),
    400: milestoneError,
    401: milestoneError,
    403: milestoneError,
    404: milestoneError,
    500: milestoneError,
  },
})

const VerificationRequestSchema = registry.register(
  'VerificationRequest',
  z.object({
    targetId: z.string().trim().min(1),
    result: z.enum(['approved', 'rejected']),
    disputed: z.boolean().optional(),
    evidenceHash: z.string().trim().regex(/^[0-9a-f]{32,128}$/i),
    evidenceReferenceUrl: z.string().trim().url().refine((value) => {
      const protocol = new URL(value).protocol
      return protocol === 'http:' || protocol === 'https:'
    }),
  }),
)
const VerificationRecordSchema = z.object({
  id: z.string(),
  verifierUserId: z.string(),
  targetId: z.string(),
  result: z.enum(['approved', 'rejected']),
  evidenceHash: z.string().nullable(),
  disputed: z.boolean(),
  timestamp: z.string(),
})
const EvidenceReferenceSchema = z.object({
  id: z.string(),
  verificationId: z.string(),
  evidenceHash: z.string(),
  referenceUrl: z.string(),
  expiresAt: z.string(),
  createdAt: z.string(),
})
const IdempotencyResultSchema = z.object({
  key: z.string().nullable(),
  replayed: z.boolean(),
})
const VerificationResponseSchema = z.object({
  verification: VerificationRecordSchema,
  evidenceReference: EvidenceReferenceSchema,
  idempotency: IdempotencyResultSchema.optional(),
})
const verificationSecurity = [{ bearerAuth: [] }]
const verificationError = jsonResponse('Request failed', ErrorEnvelope)

registry.registerPath({
  method: 'post',
  path: '/api/verifications',
  operationId: 'createVerification',
  summary: 'Record a verification decision',
  tags: ['Milestones'],
  security: verificationSecurity,
  parameters: [{ name: 'Idempotency-Key', in: 'header', schema: { type: 'string', maxLength: 255 } }],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: VerificationRequestSchema } },
    },
  },
  responses: {
    201: jsonResponse('Verification recorded', VerificationResponseSchema),
    200: jsonResponse('Idempotent verification replay', VerificationResponseSchema),
    400: verificationError,
    401: verificationError,
    403: verificationError,
    409: verificationError,
    422: verificationError,
    500: verificationError,
  },
})

registry.registerPath({
  method: 'get',
  path: '/api/verifications',
  operationId: 'listVerifications',
  summary: 'List verifications',
  description: 'Admin-only list using offset pagination. Limit defaults to 100 and is capped at 500.',
  tags: ['Milestones'],
  security: verificationSecurity,
  parameters: [
    { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 500, default: 100 } },
    { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } },
  ],
  responses: {
    200: jsonResponse('Paginated verification records', z.object({
      verifications: z.array(VerificationRecordSchema),
      pagination: z.object({
        limit: z.number(),
        offset: z.number(),
        count: z.number(),
        hasMore: z.boolean(),
      }),
    })),
    401: verificationError,
    403: verificationError,
    500: verificationError,
  },
})

const BulkVerificationRequestSchema = registry.register(
  'BulkVerificationRequest',
  z.array(VerificationRequestSchema).min(1).max(100),
)
const BulkVerificationResultSchema = z.object({
  targetId: z.string(),
  success: z.boolean(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
  verification: VerificationRecordSchema.optional(),
  evidenceReference: EvidenceReferenceSchema.optional(),
})

registry.registerPath({
  method: 'post',
  path: '/api/verifications/bulk',
  operationId: 'bulkCreateVerifications',
  summary: 'Record multiple verification decisions',
  description: 'Accepts between 1 and 100 items and returns per-item results, including partial failures.',
  tags: ['Milestones'],
  security: verificationSecurity,
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: BulkVerificationRequestSchema } },
    },
  },
  responses: {
    200: jsonResponse('Bulk verification results', z.object({
      results: z.array(BulkVerificationResultSchema),
      summary: z.object({
        total: z.number(),
        succeeded: z.number(),
        failed: z.number(),
      }),
    })),
    400: verificationError,
    401: verificationError,
    403: verificationError,
    500: verificationError,
  },
})

// Jobs
registry.registerPath({
  method: 'post',
  path: '/api/jobs/enqueue',
  summary: 'Enqueue a background job',
  tags: ['Jobs'],
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            type: z.string(),
            payload: z.any(),
            delayMs: z.number().optional(),
            maxAttempts: z.number().optional(),
          }),
        },
      },
    },
  },
  responses: {
    202: {
      description: 'Job enqueued',
      content: { 'application/json': { schema: z.any() } },
    },
  },
})

// Analytics
registry.registerPath({
  method: 'get',
  path: '/api/analytics/summary',
  summary: 'Get analytics summary',
  tags: ['Analytics'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: 'Analytics summary',
      content: { 'application/json': { schema: z.any() } },
    },
  },
})

// ==================== JOBS ROUTES ====================

// GET /api/jobs/metrics
registry.registerPath({
  method: 'get',
  path: '/api/jobs/metrics',
  summary: 'Get queue metrics',
  tags: ['Jobs'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: 'Queue metrics',
      content: {
        'application/json': {
          schema: z.object({
            running: z.boolean(),
            queueDepth: z.number(),
            delayedJobs: z.number(),
            activeJobs: z.number(),
            totals: z.object({
              executions: z.number(),
              failed: z.number(),
            }),
          }),
        },
      },
    },
  },
})

// GET /api/jobs/deadletters
registry.registerPath({
  method: 'get',
  path: '/api/jobs/deadletters',
  summary: 'List dead-letter jobs',
  tags: ['Jobs'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: 'List of dead-letter jobs',
      content: {
        'application/json': {
          schema: z.object({
            deadLetters: z.array(z.any()),
          }),
        },
      },
    },
  },
})

// GET /api/jobs/deadletters/:id
registry.registerPath({
  method: 'get',
  path: '/api/jobs/deadletters/{id}',
  summary: 'Get a dead-letter job by ID',
  tags: ['Jobs'],
  parameters: [
    {
      name: 'id',
      in: 'path',
      required: true,
      schema: { type: 'string' },
    },
  ],
  responses: {
    200: { description: 'Dead-letter job details' },
    404: { description: 'Job not found' },
  },
})

// POST /api/jobs/deadletters/:id/replay
registry.registerPath({
  method: 'post',
  path: '/api/jobs/deadletters/{id}/replay',
  summary: 'Replay a dead-letter job',
  tags: ['Jobs'],
  parameters: [
    {
      name: 'id',
      in: 'path',
      required: true,
      schema: { type: 'string' },
    },
  ],
  responses: {
    202: { description: 'Job replayed' },
    404: { description: 'Job not found' },
  },
})

// GET /api/jobs/health
registry.registerPath({
  method: 'get',
  path: '/api/jobs/health',
  summary: 'Get queue health status',
  tags: ['Jobs'],
  responses: {
    200: {
      description: 'Queue health',
      content: {
        'application/json': {
          schema: z.object({
            status: z.enum(['ok', 'degraded', 'down']),
            timestamp: z.string().datetime(),
            queue: z.object({
              running: z.boolean(),
              queueDepth: z.number(),
              delayedJobs: z.number(),
              activeJobs: z.number(),
              failureRate: z.number(),
            }),
          }),
        },
      },
    },
  },
})

// ==================== TRANSACTIONS ROUTES ====================

// GET /api/transactions
registry.registerPath({
  method: 'get',
  path: '/api/transactions',
  summary: 'Get user transaction history',
  tags: ['Transactions'],
  security: [{ bearerAuth: [] }],
  parameters: [
    { name: 'type', in: 'query', schema: { type: 'string' } },
    { name: 'vault_id', in: 'query', schema: { type: 'string' } },
    { name: 'date_from', in: 'query', schema: { type: 'string', format: 'date' } },
    { name: 'date_to', in: 'query', schema: { type: 'string', format: 'date' } },
    { name: 'amount_min', in: 'query', schema: { type: 'string' } },
    { name: 'amount_max', in: 'query', schema: { type: 'string' } },
    { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 } },
    { name: 'cursor', in: 'query', schema: { type: 'string' } },
  ],
  responses: {
    200: {
      description: 'Transaction list',
      content: {
        'application/json': {
          schema: z.object({
            data: z.array(z.any()),
            pagination: z.any(),
          }),
        },
      },
    },
  },
})

// GET /api/transactions/:id
registry.registerPath({
  method: 'get',
  path: '/api/transactions/{id}',
  summary: 'Get transaction by ID',
  tags: ['Transactions'],
  security: [{ bearerAuth: [] }],
  parameters: [
    {
      name: 'id',
      in: 'path',
      required: true,
      schema: { type: 'string' },
    },
  ],
  responses: {
    200: { description: 'Transaction details' },
    404: { description: 'Transaction not found' },
  },
})

// GET /api/transactions/vault/:vaultId
registry.registerPath({
  method: 'get',
  path: '/api/transactions/vault/{vaultId}',
  summary: 'Get transactions for a vault',
  tags: ['Transactions'],
  security: [{ bearerAuth: [] }],
  parameters: [
    {
      name: 'vaultId',
      in: 'path',
      required: true,
      schema: { type: 'string' },
    },
  ],
  responses: {
    200: { description: 'Vault transactions' },
    404: { description: 'Vault not found' },
  },
})

// ==================== ANALYTICS ROUTES (Missing) ====================

// GET /api/analytics/vaults
registry.registerPath({
  method: 'get',
  path: '/api/analytics/vaults',
  summary: 'Get vault analytics',
  tags: ['Analytics'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: 'Vault analytics',
      content: {
        'application/json': {
          schema: z.object({
            vaults: z.array(z.any()),
            generatedAt: z.string().datetime(),
          }),
        },
      },
    },
  },
})

// GET /api/analytics/vaults/:id
registry.registerPath({
  method: 'get',
  path: '/api/analytics/vaults/{id}',
  summary: 'Get vault analytics by ID',
  tags: ['Analytics'],
  parameters: [
    {
      name: 'id',
      in: 'path',
      required: true,
      schema: { type: 'string' },
    },
  ],
  responses: {
    200: { description: 'Vault analytics' },
  },
})

// GET /api/analytics/milestones/trends
registry.registerPath({
  method: 'get',
  path: '/api/analytics/milestones/trends',
  summary: 'Get milestone trends',
  tags: ['Analytics'],
  security: [{ bearerAuth: [] }],
  parameters: [
    { name: 'from', in: 'query', required: true, schema: { type: 'string', format: 'date-time' } },
    { name: 'to', in: 'query', required: true, schema: { type: 'string', format: 'date-time' } },
    { name: 'groupBy', in: 'query', schema: { type: 'string', enum: ['day', 'week'] } },
  ],
  responses: {
    200: {
      description: 'Milestone trends',
      content: {
        'application/json': {
          schema: z.object({
            from: z.string().datetime(),
            to: z.string().datetime(),
            groupBy: z.enum(['day', 'week']),
            buckets: z.array(z.any()),
          }),
        },
      },
    },
  },
})

// GET /api/analytics/behavior
registry.registerPath({
  method: 'get',
  path: '/api/analytics/behavior',
  summary: 'Get user behavior analytics',
  tags: ['Analytics'],
  security: [{ bearerAuth: [] }],
  parameters: [
    { name: 'userId', in: 'query', required: true, schema: { type: 'string' } },
    { name: 'baseScorePerSuccess', in: 'query', schema: { type: 'integer', default: 10 } },
    { name: 'penaltyPerFailure', in: 'query', schema: { type: 'integer', default: 5 } },
    { name: 'from', in: 'query', schema: { type: 'string', format: 'date-time' } },
    { name: 'to', in: 'query', schema: { type: 'string', format: 'date-time' } },
  ],
  responses: {
    200: {
      description: 'User behavior score',
      content: {
        'application/json': {
          schema: z.object({
            userId: z.string(),
            successes: z.number(),
            failures: z.number(),
            behaviorScore: z.number(),
            evaluatedFrom: z.string().datetime().nullable(),
            evaluatedTo: z.string().datetime().nullable(),
          }),
        },
      },
    },
  },
})

// ==================== ADMIN ROUTES ====================

// GET /api/admin/users
registry.registerPath({
  method: 'get',
  path: '/api/admin/users',
  summary: 'List all users (admin)',
  tags: ['Admin'],
  security: [{ bearerAuth: [] }],
  parameters: [
    { name: 'role', in: 'query', schema: { type: 'string', enum: ['USER', 'VERIFIER', 'ADMIN'] } },
    { name: 'status', in: 'query', schema: { type: 'string', enum: ['ACTIVE', 'INACTIVE', 'SUSPENDED'] } },
    { name: 'search', in: 'query', schema: { type: 'string' } },
    { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 } },
    { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 } },
    { name: 'includeDeleted', in: 'query', schema: { type: 'boolean', default: false } },
  ],
  responses: {
    200: { description: 'List of users' },
  },
})

// PATCH /api/admin/users/:id/role
registry.registerPath({
  method: 'patch',
  path: '/api/admin/users/{id}/role',
  summary: 'Update user role',
  tags: ['Admin'],
  security: [{ bearerAuth: [] }],
  parameters: [
    {
      name: 'id',
      in: 'path',
      required: true,
      schema: { type: 'string' },
    },
  ],
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            role: z.enum(['USER', 'VERIFIER', 'ADMIN']),
          }),
        },
      },
    },
  },
  responses: {
    200: { description: 'Role updated' },
    400: { description: 'Invalid role' },
    404: { description: 'User not found' },
  },
})

// PATCH /api/admin/users/:id/status
registry.registerPath({
  method: 'patch',
  path: '/api/admin/users/{id}/status',
  summary: 'Update user status',
  tags: ['Admin'],
  security: [{ bearerAuth: [] }],
  parameters: [
    {
      name: 'id',
      in: 'path',
      required: true,
      schema: { type: 'string' },
    },
  ],
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            status: z.enum(['ACTIVE', 'INACTIVE', 'SUSPENDED']),
          }),
        },
      },
    },
  },
  responses: {
    200: { description: 'Status updated' },
    404: { description: 'User not found' },
  },
})

// DELETE /api/admin/users/:id
registry.registerPath({
  method: 'delete',
  path: '/api/admin/users/{id}',
  summary: 'Delete user (soft or hard)',
  tags: ['Admin'],
  security: [{ bearerAuth: [] }],
  parameters: [
    {
      name: 'id',
      in: 'path',
      required: true,
      schema: { type: 'string' },
    },
    { name: 'hard', in: 'query', schema: { type: 'boolean', default: false } },
  ],
  responses: {
    200: { description: 'User deleted' },
    400: { description: 'Cannot delete own account' },
    404: { description: 'User not found' },
  },
})

// POST /api/admin/users/:id/restore
registry.registerPath({
  method: 'post',
  path: '/api/admin/users/{id}/restore',
  summary: 'Restore a soft-deleted user',
  tags: ['Admin'],
  security: [{ bearerAuth: [] }],
  parameters: [
    {
      name: 'id',
      in: 'path',
      required: true,
      schema: { type: 'string' },
    },
  ],
  responses: {
    200: { description: 'User restored' },
    400: { description: 'User not deleted' },
    404: { description: 'User not found' },
  },
})

// POST /api/admin/users/:userId/revoke-sessions
registry.registerPath({
  method: 'post',
  path: '/api/admin/users/{userId}/revoke-sessions',
  summary: 'Revoke all user sessions',
  tags: ['Admin'],
  security: [{ bearerAuth: [] }],
  parameters: [
    {
      name: 'userId',
      in: 'path',
      required: true,
      schema: { type: 'string' },
    },
  ],
  responses: {
    200: { description: 'Sessions revoked' },
  },
})

// GET /api/admin/audit-logs
registry.registerPath({
  method: 'get',
  path: '/api/admin/audit-logs',
  summary: 'List audit logs',
  tags: ['Admin'],
  security: [{ bearerAuth: [] }],
  parameters: [
    { name: 'actor_user_id', in: 'query', schema: { type: 'string' } },
    { name: 'action', in: 'query', schema: { type: 'string' } },
    { name: 'target_type', in: 'query', schema: { type: 'string' } },
    { name: 'target_id', in: 'query', schema: { type: 'string' } },
    { name: 'limit', in: 'query', schema: { type: 'integer', default: 50 } },
    { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 } },
  ],
  responses: {
    200: {
      description: 'Audit logs',
      content: {
        'application/json': {
          schema: z.object({
            audit_logs: z.array(z.any()),
            count: z.number(),
            total: z.number(),
            limit: z.number().optional(),
            offset: z.number(),
            has_more: z.boolean(),
          }),
        },
      },
    },
  },
})

// GET /api/admin/audit-logs/:id
registry.registerPath({
  method: 'get',
  path: '/api/admin/audit-logs/{id}',
  summary: 'Get audit log by ID',
  tags: ['Admin'],
  security: [{ bearerAuth: [] }],
  parameters: [
    {
      name: 'id',
      in: 'path',
      required: true,
      schema: { type: 'string' },
    },
  ],
  responses: {
    200: { description: 'Audit log details' },
    404: { description: 'Not found' },
  },
})

// POST /api/admin/overrides/vaults/:id/cancel
registry.registerPath({
  method: 'post',
  path: '/api/admin/overrides/vaults/{id}/cancel',
  summary: 'Admin override to cancel a vault',
  tags: ['Admin'],
  security: [{ bearerAuth: [] }],
  parameters: [
    {
      name: 'id',
      in: 'path',
      required: true,
      schema: { type: 'string' },
    },
  ],
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            reasonCode: z.enum([
              'USER_REQUEST',
              'FRAUD_DETECTED',
              'SYSTEM_ERROR',
              'POLICY_VIOLATION',
              'EMERGENCY_ADMIN_ACTION',
              'COMPLIANCE_REQUIREMENT',
              'TESTING_CLEANUP',
            ]),
            reason: z.string().optional(),
            idempotencyKey: z.string().optional(),
            details: z.string().optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: { description: 'Vault cancelled' },
    400: { description: 'Invalid reason code' },
    404: { description: 'Vault not found' },
    409: { description: 'Vault already cancelled or not cancellable' },
  },
})

// ==================== ADMIN VERIFIERS ROUTES ====================

const verifierStatusSchema = z
  .enum(['pending', 'approved', 'suspended', 'deactivated'])
  .openapi({
    description:
      'Verifier lifecycle status. Allowed transitions: pending→approved|deactivated, ' +
      'approved→suspended|deactivated, suspended→approved|deactivated, deactivated→pending|approved.',
    example: 'approved',
  })

const VerifierProfileSchema = registry.register(
  'VerifierProfile',
  z.object({
    userId: z.string().openapi({
      description: 'Stellar public key that identifies the verifier',
      example: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
    }),
    displayName: z.string().nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).nullable().optional(),
    status: verifierStatusSchema,
    createdAt: z.string().datetime(),
    approvedAt: z.string().datetime().nullable().optional(),
    suspendedAt: z.string().datetime().nullable().optional(),
    deactivatedAt: z.string().datetime().nullable().optional(),
  })
)

const VerifierStatsSchema = registry.register(
  'VerifierStats',
  z.object({
    totalVerifications: z.number().int().openapi({ example: 12 }),
    approvals: z.number().int().openapi({ example: 9 }),
    rejections: z.number().int().openapi({ example: 3 }),
    disputes: z.number().int().openapi({ example: 1 }),
    approvalRatio: z.number().openapi({ example: 0.75 }),
    rejectionRatio: z.number().openapi({ example: 0.25 }),
    disputeRate: z.number().openapi({ example: 0.0833 }),
  })
)

const VerifierWithStatsSchema = registry.register(
  'VerifierWithStats',
  z.object({
    profile: VerifierProfileSchema,
    stats: VerifierStatsSchema,
  })
)

const VerifierPaginationSchema = registry.register(
  'VerifierPagination',
  z.object({
    limit: z.number().int().openapi({ description: 'Page size in effect (max 200)', example: 50 }),
    offset: z.number().int().openapi({ description: 'Zero-based offset of the first item', example: 0 }),
    count: z.number().int().openapi({ description: 'Number of items in this page', example: 2 }),
    hasMore: z.boolean().openapi({ description: 'Whether another page is likely available', example: false }),
  })
)

const VerifierListResponseSchema = registry.register(
  'VerifierListResponse',
  z.object({
    verifiers: z.array(VerifierWithStatsSchema),
    pagination: VerifierPaginationSchema,
  })
)

const VerifierCreateResponseSchema = registry.register(
  'VerifierCreateResponse',
  z.object({
    profile: VerifierProfileSchema,
    stats: VerifierStatsSchema,
    auditLogId: z.string().optional().openapi({ description: 'Audit log entry id when one was written' }),
  })
)

const VerifierMutationResponseSchema = registry.register(
  'VerifierMutationResponse',
  z.object({
    profile: VerifierProfileSchema,
    stats: VerifierStatsSchema,
    auditLogId: z.string().nullable().openapi({
      description: 'Audit log entry id, or null when the request was a no-op',
    }),
    changedFields: z.array(z.string()).openapi({
      description: 'Profile fields changed by this request',
      example: ['status'],
    }),
  })
)

const CreateVerifierRequestSchema = registry.register(
  'CreateVerifierRequest',
  z.object({
    userId: z.string().min(1).openapi({
      description: 'Stellar public key of the verifier to create',
      example: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
    }),
    displayName: z.string().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    status: verifierStatusSchema.optional(),
    reason: z.string().optional().openapi({ description: 'Reason recorded on the audit log entry' }),
  })
)

const UpdateVerifierRequestSchema = registry.register(
  'UpdateVerifierRequest',
  z.object({
    displayName: z.string().nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).nullable().optional(),
    status: verifierStatusSchema.optional(),
    reason: z.string().optional().openapi({ description: 'Reason recorded on the audit log entry' }),
  })
)

const VerifierReasonRequestSchema = registry.register(
  'VerifierReasonRequest',
  z.object({
    reason: z.string().optional().openapi({ description: 'Reason recorded on the audit log entry' }),
  })
)

const VerifierErrorResponseSchema = registry.register(
  'VerifierErrorResponse',
  z.object({
    error: z.string().openapi({ example: 'verifier not found' }),
  })
)

// Route handlers respond with `{ error: string }`; errors handed to the global
// error handler (e.g. AppError.validation for an invalid Stellar key) use the
// shared ErrorEnvelope instead, so both shapes are documented for those codes.
const VerifierOrEnvelopeErrorSchema = z.union([
  ErrorEnvelope,
  VerifierErrorResponseSchema,
])

const verifierUserIdParameter = {
  name: 'userId',
  in: 'path' as const,
  required: true,
  schema: { type: 'string' as const },
  description: 'Verifier identifier (Stellar public key)',
}

const verifierSecurity = [{ bearerAuth: [] }]

const verifierErrorResponse = (
  description: string,
  schema: z.ZodTypeAny = VerifierErrorResponseSchema,
) => ({
  description,
  content: { 'application/json': { schema } },
})

const requestIdHeader = {
  'X-Request-Id': {
    description: 'Request correlation id; echoes the inbound x-request-id header when supplied',
    schema: { type: 'string' as const },
  },
}

// GET /api/admin/verifiers
registry.registerPath({
  method: 'get',
  path: '/api/admin/verifiers',
  operationId: 'adminListVerifiers',
  summary: 'List verifier profiles with aggregate stats',
  description:
    'Returns verifier profiles ordered by the underlying table order. `limit` is ' +
    'clamped to 200 and defaults to 50; invalid values fall back to the defaults.',
  tags: ['Admin Verifiers'],
  security: verifierSecurity,
  parameters: [
    { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
    { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } },
  ],
  responses: {
    200: {
      description: 'Paginated verifier profiles with aggregate verification stats',
      content: { 'application/json': { schema: VerifierListResponseSchema } },
    },
    401: verifierErrorResponse('Missing or invalid bearer token'),
    403: verifierErrorResponse('Admin role required'),
    500: verifierErrorResponse('Unexpected server error', VerifierOrEnvelopeErrorSchema),
  },
})

// GET /api/admin/verifiers/:userId
registry.registerPath({
  method: 'get',
  path: '/api/admin/verifiers/{userId}',
  operationId: 'adminGetVerifier',
  summary: 'Get a verifier profile and its stats',
  tags: ['Admin Verifiers'],
  security: verifierSecurity,
  parameters: [verifierUserIdParameter],
  responses: {
    200: {
      description: 'Verifier profile and aggregate stats',
      content: { 'application/json': { schema: VerifierWithStatsSchema } },
    },
    400: verifierErrorResponse('Invalid userId (empty or longer than 128 characters)'),
    401: verifierErrorResponse('Missing or invalid bearer token'),
    403: verifierErrorResponse('Admin role required'),
    404: verifierErrorResponse('Verifier not found'),
    500: verifierErrorResponse('Unexpected server error', VerifierOrEnvelopeErrorSchema),
  },
})

// POST /api/admin/verifiers
registry.registerPath({
  method: 'post',
  path: '/api/admin/verifiers',
  operationId: 'adminCreateVerifier',
  summary: 'Create a verifier profile',
  description:
    '`userId` must be a valid Stellar public key. When `status` is omitted the ' +
    'profile is created as `pending`. A unique-constraint violation returns 409.',
  tags: ['Admin Verifiers'],
  security: verifierSecurity,
  request: {
    body: { content: { 'application/json': { schema: CreateVerifierRequestSchema } } },
  },
  responses: {
    201: {
      description: 'Verifier profile created',
      content: { 'application/json': { schema: VerifierCreateResponseSchema } },
    },
    400: verifierErrorResponse(
      'Missing userId, invalid Stellar public key, non-string displayName, non-object metadata or invalid status',
      VerifierOrEnvelopeErrorSchema,
    ),
    401: verifierErrorResponse('Missing or invalid bearer token'),
    403: verifierErrorResponse('Admin role required'),
    409: verifierErrorResponse('Verifier already exists'),
    500: verifierErrorResponse('Unexpected server error'),
  },
})

// PATCH /api/admin/verifiers/:userId
registry.registerPath({
  method: 'patch',
  path: '/api/admin/verifiers/{userId}',
  operationId: 'adminUpdateVerifier',
  summary: 'Update a verifier profile',
  description:
    'Only the provided fields are updated. `displayName` and `metadata` accept ' +
    '`null` to clear them. Status changes follow the verifier transition matrix; ' +
    'an illegal transition returns 409.',
  tags: ['Admin Verifiers'],
  security: verifierSecurity,
  parameters: [verifierUserIdParameter],
  request: {
    body: { content: { 'application/json': { schema: UpdateVerifierRequestSchema } } },
  },
  responses: {
    200: {
      description: 'Updated verifier profile',
      content: { 'application/json': { schema: VerifierMutationResponseSchema } },
    },
    400: verifierErrorResponse('Non-string displayName, non-object metadata or invalid status'),
    401: verifierErrorResponse('Missing or invalid bearer token'),
    403: verifierErrorResponse('Admin role required'),
    404: verifierErrorResponse('Verifier not found'),
    409: verifierErrorResponse('Invalid verifier status transition'),
    500: verifierErrorResponse('Unexpected server error'),
  },
})

// DELETE /api/admin/verifiers/:userId
registry.registerPath({
  method: 'delete',
  path: '/api/admin/verifiers/{userId}',
  operationId: 'adminDeleteVerifier',
  summary: 'Delete a verifier profile',
  tags: ['Admin Verifiers'],
  security: verifierSecurity,
  parameters: [verifierUserIdParameter],
  request: {
    body: {
      required: false,
      content: { 'application/json': { schema: VerifierReasonRequestSchema } },
    },
  },
  responses: {
    204: { description: 'Verifier profile deleted; no content returned' },
    400: verifierErrorResponse('Invalid userId (empty or longer than 128 characters)'),
    401: verifierErrorResponse('Missing or invalid bearer token'),
    403: verifierErrorResponse('Admin role required'),
    404: verifierErrorResponse('Verifier not found'),
    500: verifierErrorResponse('Unexpected server error'),
  },
})

// POST /api/admin/verifiers/:userId/approve
registry.registerPath({
  method: 'post',
  path: '/api/admin/verifiers/{userId}/approve',
  operationId: 'adminApproveVerifier',
  summary: 'Approve a verifier',
  description:
    'Creates the verifier profile as `approved` when it does not exist yet, ' +
    'otherwise transitions the existing profile. A second in-flight transition ' +
    'for the same verifier returns 429.',
  tags: ['Admin Verifiers'],
  security: verifierSecurity,
  parameters: [verifierUserIdParameter],
  request: {
    body: { content: { 'application/json': { schema: VerifierReasonRequestSchema } } },
  },
  responses: {
    200: {
      description: 'Verifier approved',
      headers: requestIdHeader,
      content: { 'application/json': { schema: VerifierMutationResponseSchema } },
    },
    400: verifierErrorResponse('Invalid userId (empty or longer than 128 characters)'),
    401: verifierErrorResponse('Missing or invalid bearer token'),
    403: verifierErrorResponse('Admin role required'),
    404: verifierErrorResponse('Verifier not found'),
    409: verifierErrorResponse('Invalid verifier status transition'),
    429: verifierErrorResponse('A concurrent transition for this verifier is already in progress'),
    500: verifierErrorResponse('Unexpected server error'),
  },
})

// POST /api/admin/verifiers/:userId/suspend
registry.registerPath({
  method: 'post',
  path: '/api/admin/verifiers/{userId}/suspend',
  operationId: 'adminSuspendVerifier',
  summary: 'Suspend a verifier',
  description:
    'Creates the verifier profile as `suspended` when it does not exist yet, ' +
    'otherwise transitions the existing profile. A second in-flight transition ' +
    'for the same verifier returns 429.',
  tags: ['Admin Verifiers'],
  security: verifierSecurity,
  parameters: [verifierUserIdParameter],
  request: {
    body: { content: { 'application/json': { schema: VerifierReasonRequestSchema } } },
  },
  responses: {
    200: {
      description: 'Verifier suspended',
      headers: requestIdHeader,
      content: { 'application/json': { schema: VerifierMutationResponseSchema } },
    },
    400: verifierErrorResponse('Invalid userId (empty or longer than 128 characters)'),
    401: verifierErrorResponse('Missing or invalid bearer token'),
    403: verifierErrorResponse('Admin role required'),
    404: verifierErrorResponse('Verifier not found'),
    409: verifierErrorResponse('Invalid verifier status transition'),
    429: verifierErrorResponse('A concurrent transition for this verifier is already in progress'),
    500: verifierErrorResponse('Unexpected server error'),
  },
})

// POST /api/admin/verifiers/:userId/reinstate
registry.registerPath({
  method: 'post',
  path: '/api/admin/verifiers/{userId}/reinstate',
  operationId: 'adminReinstateVerifier',
  summary: 'Reinstate a suspended or deactivated verifier',
  description:
    'Restores a previously approved verifier to `approved`, otherwise to ' +
    '`pending`. Reinstating an already active (`approved`/`pending`) verifier ' +
    'is a no-op returning an empty `changedFields` and a `null` `auditLogId`.',
  tags: ['Admin Verifiers'],
  security: verifierSecurity,
  parameters: [verifierUserIdParameter],
  request: {
    body: { content: { 'application/json': { schema: VerifierReasonRequestSchema } } },
  },
  responses: {
    200: {
      description: 'Verifier reinstated (or already active)',
      headers: requestIdHeader,
      content: { 'application/json': { schema: VerifierMutationResponseSchema } },
    },
    400: verifierErrorResponse('Invalid userId (empty or longer than 128 characters)'),
    401: verifierErrorResponse('Missing or invalid bearer token'),
    403: verifierErrorResponse('Admin role required'),
    404: verifierErrorResponse('Verifier not found'),
    409: verifierErrorResponse('Invalid verifier status transition'),
    500: verifierErrorResponse('Unexpected server error'),
  },
})

// POST /api/admin/verifiers/:userId/deactivate
registry.registerPath({
  method: 'post',
  path: '/api/admin/verifiers/{userId}/deactivate',
  operationId: 'adminDeactivateVerifier',
  summary: 'Deactivate a verifier',
  tags: ['Admin Verifiers'],
  security: verifierSecurity,
  parameters: [verifierUserIdParameter],
  request: {
    body: { content: { 'application/json': { schema: VerifierReasonRequestSchema } } },
  },
  responses: {
    200: {
      description: 'Verifier deactivated',
      headers: requestIdHeader,
      content: { 'application/json': { schema: VerifierMutationResponseSchema } },
    },
    400: verifierErrorResponse('Invalid userId (empty or longer than 128 characters)'),
    401: verifierErrorResponse('Missing or invalid bearer token'),
    403: verifierErrorResponse('Admin role required'),
    404: verifierErrorResponse('Verifier not found'),
    409: verifierErrorResponse('Invalid verifier status transition'),
    500: verifierErrorResponse('Unexpected server error'),
  },
})

// POST /api/admin/verifiers/:userId/reactivate
registry.registerPath({
  method: 'post',
  path: '/api/admin/verifiers/{userId}/reactivate',
  operationId: 'adminReactivateVerifier',
  summary: 'Reactivate a deactivated verifier',
  description: 'Transitions a deactivated verifier back to `pending`, pending re-approval.',
  tags: ['Admin Verifiers'],
  security: verifierSecurity,
  parameters: [verifierUserIdParameter],
  request: {
    body: { content: { 'application/json': { schema: VerifierReasonRequestSchema } } },
  },
  responses: {
    200: {
      description: 'Verifier reactivated as pending',
      headers: requestIdHeader,
      content: { 'application/json': { schema: VerifierMutationResponseSchema } },
    },
    400: verifierErrorResponse('Invalid userId (empty or longer than 128 characters)'),
    401: verifierErrorResponse('Missing or invalid bearer token'),
    403: verifierErrorResponse('Admin role required'),
    404: verifierErrorResponse('Verifier not found'),
    409: verifierErrorResponse('Invalid verifier status transition'),
    500: verifierErrorResponse('Unexpected server error'),
  },
})

// ==================== EXPORT ROUTES ====================

export const ExportRequestRef = registry.register('ExportRequest', ExportRequestSchema)
export const ExportJobResponseRef = registry.register('ExportJobResponse', ExportJobResponseSchema)
export const ExportJobStatusRef = registry.register('ExportJobStatus', ExportJobStatusSchema)

// POST /api/exports/me
registry.registerPath({
  method: 'post',
  path: '/api/exports/me',
  summary: 'Enqueue a personal data export job',
  tags: ['Exports'],
  security: [{ bearerAuth: [] }],
  request: {
    query: ExportRequestSchema.pick({ format: true, scope: true }),
  },
  responses: {
    202: {
      description: 'Export job enqueued',
      content: { 'application/json': { schema: ExportJobResponseRef } },
    },
    400: { description: 'Invalid format or scope', content: { 'application/json': { schema: z.any() } } },
    429: { description: 'Export quota exceeded' },
    409: { description: 'Idempotency key conflict' },
  },
})

// POST /api/exports/admin
registry.registerPath({
  method: 'post',
  path: '/api/exports/admin',
  summary: 'Enqueue an admin export job (all users or target user)',
  tags: ['Exports'],
  security: [{ bearerAuth: [] }],
  request: {
    query: ExportRequestSchema,
  },
  responses: {
    202: {
      description: 'Export job enqueued',
      content: { 'application/json': { schema: ExportJobResponseRef } },
    },
    400: { description: 'Invalid format or scope', content: { 'application/json': { schema: z.any() } } },
    403: { description: 'Admin access required' },
    429: { description: 'Export quota exceeded' },
    409: { description: 'Idempotency key conflict' },
  },
})

// GET /api/exports/status/:jobId
registry.registerPath({
  method: 'get',
  path: '/api/exports/status/{jobId}',
  summary: 'Poll export job status',
  tags: ['Exports'],
  security: [{ bearerAuth: [] }],
  parameters: [
    { name: 'jobId', in: 'path', required: true, schema: { type: 'string' } },
  ],
  responses: {
    200: {
      description: 'Export job status',
      content: { 'application/json': { schema: ExportJobStatusRef } },
    },
    403: { description: 'Access denied' },
    404: { description: 'Job not found' },
  },
})

// GET /api/exports/download/:token
registry.registerPath({
  method: 'get',
  path: '/api/exports/download/{token}',
  summary: 'Download completed export file',
  tags: ['Exports'],
  parameters: [
    { name: 'token', in: 'path', required: true, schema: { type: 'string' }, description: 'Signed download token from status response' },
  ],
  responses: {
    200: {
      description: 'Export file content',
      content: {
        'application/json': { schema: z.any() },
        'text/csv': { schema: z.any() },
      },
    },
    401: { description: 'Invalid or expired download token' },
    404: { description: 'Export not ready or not found' },
  },
})

// GET /api/admin/db/metrics
registry.registerPath({
  method: 'get',
  path: '/api/admin/db/metrics',
  summary: 'Get database pool metrics',
  tags: ['Admin'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: 'Database metrics',
      content: {
        'application/json': {
          schema: z.object({
            data: z.object({
              timestamp: z.string().datetime(),
              isHealthy: z.boolean(),
              pool: z.object({
                available: z.number(),
                waiting: z.number(),
                total: z.number(),
                capacity: z.number(),
              }),
              slowQueries: z.array(z.any()),
              warnings: z.array(z.string()),
            }),
          }),
        },
      },
    },
  },
})


// ==================== ORG VAULTS & SAVED SEARCHES ====================
// Routes from src/routes/orgVaults.ts, mounted at /api/organizations.

const PagePagination = registry.register(
  'PagePagination',
  z.object({
    page: z.number().int().openapi({ example: 1 }),
    pageSize: z.number().int().openapi({ example: 20 }),
    total: z.number().int().openapi({ example: 42 }),
    totalPages: z.number().int().openapi({ example: 3 }),
    hasNext: z.boolean(),
    hasPrev: z.boolean(),
  }),
)

const OrgErrorResponse = z.object({
  error: z.string().openapi({ example: 'Internal server error' }),
})

const ORG_ID_PARAM = {
  name: 'orgId',
  in: 'path' as const,
  required: true,
  schema: { type: 'string' as const, example: 'org_123' },
}

const SEARCH_ID_PARAM = {
  name: 'searchId',
  in: 'path' as const,
  required: true,
  schema: { type: 'string' as const },
}

const PAGE_PARAM = {
  name: 'page',
  in: 'query' as const,
  schema: { type: 'integer' as const, minimum: 1, default: 1 },
}

const PAGE_SIZE_PARAM = {
  name: 'pageSize',
  in: 'query' as const,
  schema: { type: 'integer' as const, minimum: 1, maximum: 100, default: 20 },
}

const CURSOR_LIMIT_PARAM = {
  name: 'limit',
  in: 'query' as const,
  schema: { type: 'integer' as const, minimum: 1, maximum: 100, default: 20 },
}

const OrgVaultStatus = z.enum([
  'draft',
  'active',
  'completed',
  'failed',
  'cancelled',
])

const OrgVaultSchema = registry.register(
  'OrgVault',
  z.object({
    id: z.string(),
    creator: z.string(),
    verifier: z.string(),
    amount: z.string().openapi({ example: '100.0000000' }),
    status: OrgVaultStatus,
    orgId: z.string(),
    startTimestamp: z.string().datetime(),
    endTimestamp: z.string().datetime(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  }),
)

const SavedSearchQueryDefinitionSchema = registry.register(
  'SavedSearchQueryDefinition',
  z.object({
    q: z.string().max(200).optional().openapi({ description: 'Free-text search term (sanitized)' }),
    status: OrgVaultStatus.optional(),
    verifier: z.string().max(256).optional(),
    amount_min: z.string().regex(/^\d+(\.\d+)?$/).optional().openapi({ description: 'Inclusive lower amount bound' }),
    amount_max: z.string().regex(/^\d+(\.\d+)?$/).optional().openapi({ description: 'Inclusive upper amount bound' }),
    date_from: z.string().optional().openapi({ description: 'ISO 8601 date or timestamp (inclusive lower created_at bound)' }),
    date_to: z.string().optional().openapi({ description: 'ISO 8601 date or timestamp (inclusive upper created_at bound)' }),
    sort_by: z.enum(['created_at', 'amount', 'end_date', 'status']).optional(),
    sort_order: z.enum(['asc', 'desc']).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
)

const OrgVaultSearchSchema = registry.register(
  'OrgVaultSearch',
  z.object({
    id: z.string(),
    org_id: z.string(),
    name: z.string().openapi({ example: 'High-value active vaults' }),
    query_definition: SavedSearchQueryDefinitionSchema,
    alerts_enabled: z.boolean(),
    alert_recipient: z.string().nullable(),
    alert_frequency_ms: z.number().int().openapi({ example: 3_600_000 }),
    last_evaluated_at: z.string().datetime().nullable(),
    last_result_hash: z.string().nullable(),
    created_by: z.string(),
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
  }),
)

const OrgVaultSearchResultSchema = registry.register(
  'OrgVaultSearchResult',
  z.object({
    id: z.string(),
    creator: z.string(),
    verifier: z.string(),
    amount: z.string(),
    status: OrgVaultStatus,
    organization_id: z.string(),
    start_date: z.string().datetime(),
    end_date: z.string().datetime(),
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
  }),
)

// GET /api/organizations/:orgId/vaults
registry.registerPath({
  method: 'get',
  path: '/api/organizations/{orgId}/vaults',
  summary: 'List vaults belonging to an organization',
  description:
    'Offset-paginated listing of the org\'s non-deleted vaults, with optional status/creator filters and sorting.',
  tags: ['Org Vaults'],
  security: [{ bearerAuth: [] }],
  parameters: [
    ORG_ID_PARAM,
    PAGE_PARAM,
    PAGE_SIZE_PARAM,
    {
      name: 'sortBy',
      in: 'query',
      schema: { type: 'string', enum: ['createdAt', 'amount', 'endTimestamp', 'status'] },
    },
    { name: 'sortOrder', in: 'query', schema: { type: 'string', enum: ['asc', 'desc'] } },
    { name: 'status', in: 'query', schema: { type: 'string', enum: ['draft', 'active', 'completed', 'failed', 'cancelled'] } },
    { name: 'creator', in: 'query', schema: { type: 'string' } },
  ],
  responses: {
    200: {
      description: 'Paginated org vaults',
      content: {
        'application/json': {
          schema: z.object({
            data: z.array(OrgVaultSchema),
            pagination: PagePagination,
          }),
        },
      },
    },
    401: { description: 'Authentication required', content: { 'application/json': { schema: OrgErrorResponse } } },
    403: { description: 'Caller is not a member of the organization', content: { 'application/json': { schema: OrgErrorResponse } } },
    500: { description: 'Internal server error', content: { 'application/json': { schema: OrgErrorResponse } } },
  },
})

// POST /api/organizations/:orgId/vault-searches
registry.registerPath({
  method: 'post',
  path: '/api/organizations/{orgId}/vault-searches',
  summary: 'Create a saved vault search',
  description:
    'Creates a saved search for the org. Requires owner/admin. Each org may keep at most 20 saved searches; when alerts are enabled the recipient is required and the frequency must be at least one hour.',
  tags: ['Org Vaults'],
  security: [{ bearerAuth: [] }],
  parameters: [
    ORG_ID_PARAM,
  ],
  request: {
    body: {
      content: {
        'application/json': {
          schema: z.object({
            name: z.string().min(1).max(255),
            query_definition: SavedSearchQueryDefinitionSchema,
            alerts_enabled: z.boolean().optional().default(false),
            alert_recipient: z.string().optional().openapi({ description: 'Required when alerts_enabled is true' }),
            alert_frequency_ms: z
              .number()
              .int()
              .min(3_600_000)
              .optional()
              .openapi({ description: 'Minimum 3600000 (1 hour)', example: 3_600_000 }),
          }),
        },
      },
    },
  },
  responses: {
    201: {
      description: 'Saved search created',
      content: {
        'application/json': {
          schema: z.object({ search: OrgVaultSearchSchema }),
        },
      },
    },
    400: { description: 'Invalid name, query_definition or alert settings', content: { 'application/json': { schema: OrgErrorResponse } } },
    401: { description: 'Authentication required', content: { 'application/json': { schema: OrgErrorResponse } } },
    403: { description: 'Owner or admin role required', content: { 'application/json': { schema: OrgErrorResponse } } },
    422: { description: 'Org has reached the saved-search limit (20)', content: { 'application/json': { schema: OrgErrorResponse } } },
    500: { description: 'Internal server error', content: { 'application/json': { schema: OrgErrorResponse } } },
  },
})

// GET /api/organizations/:orgId/vault-searches
registry.registerPath({
  method: 'get',
  path: '/api/organizations/{orgId}/vault-searches',
  summary: 'List saved vault searches',
  tags: ['Org Vaults'],
  security: [{ bearerAuth: [] }],
  parameters: [
    ORG_ID_PARAM,
  ],
  responses: {
    200: {
      description: 'Saved searches, newest first',
      content: {
        'application/json': {
          schema: z.object({ searches: z.array(OrgVaultSearchSchema) }),
        },
      },
    },
    401: { description: 'Authentication required', content: { 'application/json': { schema: OrgErrorResponse } } },
    403: { description: 'Caller is not a member of the organization', content: { 'application/json': { schema: OrgErrorResponse } } },
    500: { description: 'Internal server error', content: { 'application/json': { schema: OrgErrorResponse } } },
  },
})

// GET /api/organizations/:orgId/vault-searches/:searchId
registry.registerPath({
  method: 'get',
  path: '/api/organizations/{orgId}/vault-searches/{searchId}',
  summary: 'Get a saved vault search',
  tags: ['Org Vaults'],
  security: [{ bearerAuth: [] }],
  parameters: [
    ORG_ID_PARAM,
    SEARCH_ID_PARAM,
  ],
  responses: {
    200: {
      description: 'Saved search',
      content: {
        'application/json': {
          schema: z.object({ search: OrgVaultSearchSchema }),
        },
      },
    },
    401: { description: 'Authentication required', content: { 'application/json': { schema: OrgErrorResponse } } },
    403: { description: 'Caller is not a member of the organization', content: { 'application/json': { schema: OrgErrorResponse } } },
    404: { description: 'Saved search not found', content: { 'application/json': { schema: OrgErrorResponse } } },
    500: { description: 'Internal server error', content: { 'application/json': { schema: OrgErrorResponse } } },
  },
})

// DELETE /api/organizations/:orgId/vault-searches/:searchId
registry.registerPath({
  method: 'delete',
  path: '/api/organizations/{orgId}/vault-searches/{searchId}',
  summary: 'Delete a saved vault search',
  tags: ['Org Vaults'],
  security: [{ bearerAuth: [] }],
  parameters: [
    ORG_ID_PARAM,
    SEARCH_ID_PARAM,
  ],
  responses: {
    204: { description: 'Saved search deleted' },
    401: { description: 'Authentication required', content: { 'application/json': { schema: OrgErrorResponse } } },
    403: { description: 'Owner or admin role required', content: { 'application/json': { schema: OrgErrorResponse } } },
    404: { description: 'Saved search not found', content: { 'application/json': { schema: OrgErrorResponse } } },
    500: { description: 'Internal server error', content: { 'application/json': { schema: OrgErrorResponse } } },
  },
})

// GET /api/organizations/:orgId/vaults/search
registry.registerPath({
  method: 'get',
  path: '/api/organizations/{orgId}/vaults/search',
  summary: 'Search an organization\'s vaults',
  description:
    'Full-text search (tsvector with an ILIKE fallback) plus structured filters, cursor-paginated on (created_at DESC, id DESC).',
  tags: ['Org Vaults'],
  security: [{ bearerAuth: [] }],
  parameters: [
    ORG_ID_PARAM,
    { name: 'q', in: 'query', schema: { type: 'string', maxLength: 200, description: 'Sanitized free-text term' } },
    { name: 'status', in: 'query', schema: { type: 'string', enum: ['draft', 'active', 'completed', 'failed', 'cancelled'] } },
    { name: 'verifier', in: 'query', schema: { type: 'string' } },
    { name: 'amount_min', in: 'query', schema: { type: 'string' } },
    { name: 'amount_max', in: 'query', schema: { type: 'string' } },
    { name: 'date_from', in: 'query', schema: { type: 'string', description: 'ISO 8601 lower bound on created_at' } },
    { name: 'date_to', in: 'query', schema: { type: 'string', description: 'ISO 8601 upper bound on created_at' } },
    { name: 'cursor', in: 'query', schema: { type: 'string', description: 'Opaque cursor from a previous page' } },
    CURSOR_LIMIT_PARAM,
  ],
  responses: {
    200: {
      description: 'Matching vaults',
      content: {
        'application/json': {
          schema: z.object({
            data: z.array(OrgVaultSearchResultSchema),
            pagination: PaginationCursor,
          }),
        },
      },
    },
    400: { description: 'Invalid cursor', content: { 'application/json': { schema: OrgErrorResponse } } },
    401: { description: 'Authentication required', content: { 'application/json': { schema: OrgErrorResponse } } },
    403: { description: 'Caller is not a member of the organization', content: { 'application/json': { schema: OrgErrorResponse } } },
    500: { description: 'Internal server error', content: { 'application/json': { schema: OrgErrorResponse } } },
  },
})

// ==================== ORG ANALYTICS ====================
// Routes from src/routes/orgAnalytics.ts, mounted at /api/orgs
// (and at the /api/organizations alias).

const OrgAnalyticsSchema = registry.register(
  'OrgAnalytics',
  z.object({
    orgId: z.string(),
    analytics: z.object({
      totalCapital: z.string().openapi({ example: '4200.0000000' }),
      successRate: z.number().openapi({ description: 'completed / (completed + failed)', example: 0.75 }),
      activeVaults: z.number().int(),
      completedVaults: z.number().int(),
      failedVaults: z.number().int(),
    }),
    teamPerformance: z.array(
      z.object({
        creator: z.string(),
        vaultCount: z.number().int(),
        totalAmount: z.string(),
        successRate: z.number(),
      }),
    ),
    generatedAt: z.string().datetime(),
  }),
)

const OrgRiskAnalyticsSchema = registry.register(
  'OrgRiskAnalytics',
  z.object({
    orgId: z.string(),
    generatedAt: z.string().datetime(),
    range: z.object({
      startDate: z.string().datetime(),
      endDate: z.string().datetime(),
    }),
    analytics: z.object({
      totalVaults: z.number().int(),
      activeVaults: z.number().int(),
      resolvedVaults: z.number().int(),
      slashedVaults: z.number().int(),
      slashRate: z.number(),
      capitalAtRisk: z.string(),
    }),
  }),
)

const CohortRetentionSchema = registry.register(
  'CohortRetention',
  z.object({
    cohorts: z.array(
      z.object({
        cohort_period: z.string().openapi({ example: '2026-01' }),
        cohort_size: z.number().int(),
        retained_count: z.number().int(),
        retention_rate: z.number().openapi({ description: 'Fraction in [0, 1]' }),
      }),
    ),
    range: z.number().int().nullable(),
    generatedAt: z.string().datetime(),
  }),
)

const TeamRollupEntrySchema = z.object({
  teamId: z.string(),
  name: z.string(),
  slug: z.string(),
  vaultCount: z.number().int(),
  totalCapital: z.string(),
  activeVaults: z.number().int(),
  completedVaults: z.number().int(),
  failedVaults: z.number().int(),
  milestoneCount: z.number().int(),
  milestonesCompleted: z.number().int(),
  slashRate: z.number(),
})

const TeamRollupSchema = registry.register(
  'TeamRollup',
  z.object({
    orgId: z.string(),
    teams: z.array(TeamRollupEntrySchema),
    orgTotals: TeamRollupEntrySchema.omit({ teamId: true, name: true, slug: true }).extend({
      teamCount: z.number().int(),
    }),
    generatedAt: z.string().datetime(),
  }),
)

const AnalyticsReportSchema = registry.register(
  'OrgAnalyticsReport',
  z.object({
    id: z.string(),
    orgId: z.string(),
    snapshotAt: z.string().datetime(),
    createdAt: z.string().datetime(),
    sizeBytes: z.number().int(),
    downloadUrl: z.string().nullable().openapi({ description: 'Signed S3 URL or local download path' }),
  }),
)

// GET /api/orgs/:orgId/analytics/risk
registry.registerPath({
  method: 'get',
  path: '/api/orgs/{orgId}/analytics/risk',
  summary: 'Get org risk analytics',
  description: 'Slash rate, capital at risk and vault counts, optionally scoped to a date window.',
  tags: ['Org Analytics'],
  security: [{ bearerAuth: [] }],
  parameters: [
    ORG_ID_PARAM,
    { name: 'startDate', in: 'query', schema: { type: 'string', description: 'ISO 8601 window start' } },
    { name: 'endDate', in: 'query', schema: { type: 'string', description: 'ISO 8601 window end' } },
  ],
  responses: {
    200: {
      description: 'Risk analytics',
      content: { 'application/json': { schema: OrgRiskAnalyticsSchema } },
    },
    400: { description: 'Invalid date range', content: { 'application/json': { schema: OrgErrorResponse } } },
    401: { description: 'Authentication required', content: { 'application/json': { schema: OrgErrorResponse } } },
    403: { description: 'Owner or admin role required', content: { 'application/json': { schema: OrgErrorResponse } } },
  },
})

// GET /api/orgs/:orgId/analytics
registry.registerPath({
  method: 'get',
  path: '/api/orgs/{orgId}/analytics',
  summary: 'Get org vault analytics',
  description: 'Totals, success rate and a per-creator team-performance breakdown, aggregated from Postgres.',
  tags: ['Org Analytics'],
  security: [{ bearerAuth: [] }],
  parameters: [
    ORG_ID_PARAM,
  ],
  responses: {
    200: {
      description: 'Org analytics',
      content: { 'application/json': { schema: OrgAnalyticsSchema } },
    },
    401: { description: 'Authentication required', content: { 'application/json': { schema: OrgErrorResponse } } },
    403: { description: 'Owner or admin role required', content: { 'application/json': { schema: OrgErrorResponse } } },
    500: { description: 'Failed to generate org analytics', content: { 'application/json': { schema: OrgErrorResponse } } },
  },
})

// GET /api/orgs/:orgId/cohort-retention
registry.registerPath({
  method: 'get',
  path: '/api/orgs/{orgId}/cohort-retention',
  summary: 'Get cohort retention',
  description:
    'Retention cohorts read from the vault_cohort_retention materialized view. Note: the view is global, not scoped to the org.',
  tags: ['Org Analytics'],
  security: [{ bearerAuth: [] }],
  parameters: [
    ORG_ID_PARAM,
    { name: 'range', in: 'query', schema: { type: 'integer', minimum: 1, description: 'Number of most-recent cohorts to return' } },
  ],
  responses: {
    200: {
      description: 'Cohort retention data',
      content: {
        'application/json': {
          schema: z.object({
            success: z.boolean(),
            orgId: z.string(),
            data: CohortRetentionSchema,
          }),
        },
      },
    },
    401: { description: 'Authentication required', content: { 'application/json': { schema: OrgErrorResponse } } },
    403: { description: 'Owner or admin role required', content: { 'application/json': { schema: OrgErrorResponse } } },
  },
})

// GET /api/orgs/:orgId/teams/rollup
registry.registerPath({
  method: 'get',
  path: '/api/orgs/{orgId}/teams/rollup',
  summary: 'Get org team rollup',
  description: 'Per-team vault, capital and milestone totals plus org-wide totals.',
  tags: ['Org Analytics'],
  security: [{ bearerAuth: [] }],
  parameters: [
    ORG_ID_PARAM,
  ],
  responses: {
    200: {
      description: 'Team rollup',
      content: { 'application/json': { schema: TeamRollupSchema } },
    },
    401: { description: 'Authentication required', content: { 'application/json': { schema: OrgErrorResponse } } },
    403: { description: 'Owner or admin role required', content: { 'application/json': { schema: OrgErrorResponse } } },
    500: { description: 'Failed to generate team rollup', content: { 'application/json': { schema: OrgErrorResponse } } },
  },
})

// GET /api/orgs/:orgId/analytics/reports
registry.registerPath({
  method: 'get',
  path: '/api/orgs/{orgId}/analytics/reports',
  summary: 'List org analytics reports',
  description: 'Point-in-time analytics reports, newest first, with a signed download URL when available.',
  tags: ['Org Analytics'],
  security: [{ bearerAuth: [] }],
  parameters: [
    ORG_ID_PARAM,
    PAGE_PARAM,
    PAGE_SIZE_PARAM,
  ],
  responses: {
    200: {
      description: 'Paginated analytics reports',
      content: {
        'application/json': {
          schema: z.object({
            data: z.array(AnalyticsReportSchema),
            pagination: PagePagination,
          }),
        },
      },
    },
    401: { description: 'Authentication required', content: { 'application/json': { schema: OrgErrorResponse } } },
    403: { description: 'Owner or admin role required', content: { 'application/json': { schema: OrgErrorResponse } } },
  },
})

// API key management and OAuth token exchange.
const apiKeyMetadata = registry.register('ApiKeyMetadata', z.object({
  id: z.string().uuid(),
  userId: z.string().nullable(),
  orgId: z.string().uuid().nullable(),
  label: z.string(),
  scopes: z.array(z.nativeEnum(ApiScope)),
  createdAt: z.string().datetime(),
  revokedAt: z.string().datetime().nullable(),
  lastUsedAt: z.string().datetime().nullable().optional(),
  requestCount: z.number().int().optional(),
  lastIp: z.string().nullable().optional(),
}))

const apiKeySecretResponse = z.object({
  apiKey: z.string().openapi({ description: 'Secret returned only on creation or rotation.' }),
  apiKeyMeta: apiKeyMetadata,
})

const stringError = z.object({ error: z.string() })
const validationError = z.object({
  error: z.object({
    code: z.literal('VALIDATION_ERROR'),
    message: z.string(),
    fields: z.array(z.object({ path: z.string(), message: z.string(), code: z.string() })),
  }),
})
const stepUpError = z.object({
  error: z.string(),
  challenge: z.string(),
  stepUpRequired: z.literal(true),
})
const oauthError = z.object({ error: z.string(), error_description: z.string() })
const unauthorized = jsonResponse('Missing, invalid, or expired bearer token', stringError)
const invalidRequest = jsonResponse('Request validation failed', validationError)
const keyNotFound = jsonResponse('API key not found', stringError)
const payloadTooLarge = jsonResponse('Payload exceeds the applicable size limit', ErrorEnvelope)
const unsupportedMediaType = jsonResponse('Request body must use UTF-8 JSON', ErrorEnvelope)
const rateLimited = {
  description: 'Request rate limit exceeded',
  content: {
    'text/html': { schema: z.string() },
    'application/json': { schema: stringError },
  },
}
const unexpectedError = jsonResponse('Unexpected server error', ErrorEnvelope)

const apiKeyOperations = {
  tags: ['API Keys'],
  security: [{ bearerAuth: [] }],
  servers: [{ url: '/' }],
}

function registerApiKeyPath(operation: Parameters<typeof registry.registerPath>[0] & { operationId: string }) {
  registry.registerPath({ ...operation, operationId: `${operation.operationId}Legacy`, deprecated: true })
  registry.registerPath({ ...operation, path: operation.path.replace('/api/', '/api/v1/') })
}

registerApiKeyPath({
  ...apiKeyOperations,
  method: 'get',
  path: '/api/api-keys',
  operationId: 'listApiKeys',
  summary: 'List the authenticated user’s API keys',
  request: {
    query: z.object({
      limit: z.number().int().min(1).max(100).default(50).openapi({
        description: 'Page size. Supplied values are parsed and clamped to 1–100.',
      }),
      offset: z.number().int().min(0).default(0).openapi({
        description: 'Zero-based offset. Negative values are clamped to zero.',
      }),
    }),
  },
  responses: {
    200: jsonResponse('Page of API key metadata using offset pagination', z.object({
      apiKeys: z.array(apiKeyMetadata),
      pagination: z.object({
        limit: z.number().int(),
        offset: z.number().int(),
        total: z.number().int(),
      }),
    })),
    401: unauthorized,
    429: jsonResponse('Request rate limit exceeded', stringError),
  },
})

registerApiKeyPath({
  ...apiKeyOperations,
  method: 'post',
  path: '/api/api-keys',
  operationId: 'createApiKey',
  summary: 'Create an API key',
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: createApiKeySchema.extend({
            scopes: createApiKeySchema.shape.scopes.meta({ uniqueItems: true }),
          }),
        },
      },
    },
  },
  responses: {
    201: jsonResponse('API key created', apiKeySecretResponse),
    400: invalidRequest,
    401: unauthorized,
    403: jsonResponse('Caller is not a member of the requested organization', ErrorEnvelope),
    404: jsonResponse('Organization not found', ErrorEnvelope),
    413: payloadTooLarge,
    415: unsupportedMediaType,
    429: rateLimited,
    500: unexpectedError,
  },
})

registerApiKeyPath({
  ...apiKeyOperations,
  method: 'post',
  path: '/api/api-keys/{id}/rotate',
  operationId: 'rotateApiKey',
  summary: 'Rotate an API key',
  request: { params: apiKeyIdParamSchema },
  responses: {
    200: jsonResponse('API key rotated', apiKeySecretResponse),
    400: invalidRequest,
    401: unauthorized,
    404: keyNotFound,
    413: payloadTooLarge,
    415: unsupportedMediaType,
    429: rateLimited,
  },
})

registerApiKeyPath({
  ...apiKeyOperations,
  method: 'post',
  path: '/api/api-keys/{id}/revoke',
  operationId: 'revokeApiKey',
  summary: 'Revoke an API key',
  description: 'Requires a valid step-up session. Supply it in the header or JSON body.',
  request: {
    params: apiKeyIdParamSchema,
    headers: z.object({ 'X-Step-Up-Session-Id': z.string().optional() }),
    body: {
      content: {
        'application/json': { schema: z.object({ stepUpSessionId: z.string().optional() }) },
      },
    },
  },
  responses: {
    200: jsonResponse('API key revoked', z.object({ apiKeyMeta: apiKeyMetadata })),
    400: invalidRequest,
    401: jsonResponse('Bearer authentication or step-up verification failed', z.union([stepUpError, stringError])),
    404: keyNotFound,
    413: payloadTooLarge,
    429: rateLimited,
  },
})

const oauthNoCacheHeaders = {
  'Cache-Control': { schema: { type: 'string' as const, enum: ['no-store'] } },
  Pragma: { schema: { type: 'string' as const, enum: ['no-cache'] } },
}

registry.registerPath({
  method: 'post',
  path: '/api/oauth/token',
  operationId: 'exchangeApiKeyForOAuthToken',
  summary: 'Exchange API key credentials for an OAuth access token',
  description: 'Describes the OAuth router contract. Availability depends on the deployment mounting the router at this path.',
  tags: ['API Keys'],
  security: [],
  servers: [{ url: '/' }],
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: oauthTokenRequestSchema.extend({
            client_secret: oauthTokenRequestSchema.shape.client_secret.meta({ writeOnly: true }),
            scope: oauthTokenRequestSchema.shape.scope.meta({
              description: 'Space-separated scopes. Omitted or blank uses all client grants. Up to 20 distinct scopes, each at most 64 characters.',
            }),
          }),
        },
      },
    },
  },
  responses: {
    200: {
      ...jsonResponse('Access token issued', z.object({
        access_token: z.string(),
        token_type: z.literal('Bearer'),
        expires_in: z.number().int().min(60).max(43200),
        scope: z.string(),
      })),
      headers: oauthNoCacheHeaders,
    },
    400: {
      ...jsonResponse('Unsupported grant, malformed request, or invalid scope', oauthError),
      headers: oauthNoCacheHeaders,
    },
    401: {
      ...jsonResponse('Invalid client credentials', oauthError),
      headers: oauthNoCacheHeaders,
    },
    413: payloadTooLarge,
    415: unsupportedMediaType,
    429: rateLimited,
    500: {
      ...jsonResponse('OAuth token service is unavailable', oauthError),
      headers: oauthNoCacheHeaders,
    },
  },
})

// ==================== WEBHOOK SUBSCRIPTION ROUTES ====================
// Routes from src/routes/webhooks.ts, mounted at /api/webhooks.
// Security: org-access (owner | admin | member) via bearerAuth + orgId query param.

export const WebhookSubscriptionSchema = registry.register(
  'WebhookSubscription',
  z.object({
    id: z.string().uuid().openapi({ example: '123e4567-e89b-12d3-a456-426614174000' }),
    url: z.string().url().openapi({ example: 'https://example.com/webhook' }),
    events: z.array(z.string()).openapi({ example: ['vault.created', 'vault.completed'] }),
    active: z.boolean(),
    orgId: z.string().optional().openapi({ example: 'org_123' }),
    createdAt: z.string().datetime().openapi({ example: '2026-06-02T10:00:00Z' }),
  }),
)

export const CreateWebhookRequestSchema = registry.register(
  'CreateWebhookRequest',
  z.object({
    url: z.string().url().openapi({ example: 'https://example.com/webhook' }),
    events: z.array(z.string()).openapi({ example: ['vault.created'] }),
    active: z.boolean().optional(),
  }),
)

export const CreateWebhookResponseSchema = registry.register(
  'CreateWebhookResponse',
  z.object({
    secret: z.string().openapi({
      description: 'HMAC-SHA256 signing secret. Returned once at creation; store it securely — it cannot be retrieved later.',
      example: 'sec_1234567890abcdef',
    }),
    subscription: WebhookSubscriptionSchema,
  }),
)

export const WebhookDeadLetterSchema = registry.register(
  'WebhookDeadLetter',
  z.object({
    id: z.string().uuid().openapi({ example: '123e4567-e89b-12d3-a456-426614174000' }),
    subscriber_id: z.string().uuid().openapi({ example: '123e4567-e89b-12d3-a456-426614174001' }),
    event_id: z.string().openapi({ example: 'evt_123' }),
    event_type: z.string().openapi({ example: 'vault.failed' }),
    payload: z.record(z.unknown()).nullable().openapi({ example: { vaultId: 'vault_1' } }),
    last_error: z.string().nullable().openapi({ example: 'Connection timeout' }),
    attempts: z.number().int().openapi({ example: 3 }),
    failed_at: z.string().datetime().openapi({ example: '2026-06-02T10:00:00Z' }),
    replayed_at: z.string().datetime().nullable().openapi({ example: null }),
  }),
)

export const FieldPolicySchema = registry.register(
  'FieldPolicy',
  z.object({
    mode: z.enum(['default', 'allowlist', 'denylist']).openapi({ example: 'allowlist' }),
    fields: z.array(z.string()).openapi({ example: ['vaultId', 'amount'] }),
    stripPii: z.boolean().openapi({ example: true }),
  }),
)

export const AdminWebhookSubscriberSchema = registry.register(
  'AdminWebhookSubscriber',
  z.object({
    id: z.string().uuid().openapi({ example: '123e4567-e89b-12d3-a456-426614174000' }),
    organization_id: z.string().openapi({ example: 'org_123' }),
    url: z.string().url().openapi({ example: 'https://example.com/webhook' }),
    events: z.array(z.string()).openapi({ example: ['vault.created'] }),
    active: z.boolean(),
    created_at: z.string().datetime().openapi({ example: '2026-06-02T10:00:00Z' }),
    rotated_at: z.string().datetime().nullable().openapi({ example: null }),
  }),
)

export const EgressAllowlistEntrySchema = registry.register(
  'EgressAllowlistEntry',
  z.object({
    id: z.string().uuid().openapi({ example: '123e4567-e89b-12d3-a456-426614174000' }),
    organizationId: z.string().openapi({ example: 'org_123' }),
    host: z.string().openapi({ example: 'api.partner.com' }),
    createdAt: z.string().datetime().openapi({ example: '2026-06-02T10:00:00Z' }),
  }),
)

export const SubscriberDeliveryStatsSchema = registry.register(
  'SubscriberDeliveryStats',
  z.object({
    subscriber_id: z.string().uuid().openapi({ example: '123e4567-e89b-12d3-a456-426614174000' }),
    window: z.string().openapi({ example: '24h' }),
    window_start: z.string().datetime().openapi({ example: '2026-06-01T10:00:00Z' }),
    window_end: z.string().datetime().openapi({ example: '2026-06-02T10:00:00Z' }),
    attempt_count: z.number().int().openapi({ example: 50 }),
    success_count: z.number().int().openapi({ example: 48 }),
    failure_count: z.number().int().openapi({ example: 2 }),
    success_rate: z.number().openapi({ example: 0.96 }),
    p50_latency_ms: z.number().nullable().openapi({ example: 30 }),
    p95_latency_ms: z.number().nullable().openapi({ example: 110 }),
    last_failure_reason: z.string().nullable().openapi({ example: '503 Service Unavailable' }),
    breaker_state: z.string().nullable().openapi({ example: 'CLOSED' }),
  }),
)

const webhookSecurity = [{ bearerAuth: [] }]
const webhookIdParam = {
  name: 'id',
  in: 'path' as const,
  required: true,
  schema: { type: 'string' as const, format: 'uuid' },
  description: 'Webhook subscription UUID',
}
const orgIdQueryParam = {
  name: 'orgId',
  in: 'query' as const,
  required: true,
  schema: { type: 'string' as const },
  description: 'Organization identifier',
}
const webhookError = jsonResponse('Request failed', ErrorEnvelope)

// POST /api/webhooks
registry.registerPath({
  method: 'post',
  path: '/api/webhooks',
  operationId: 'createWebhookSubscription',
  summary: 'Create a webhook subscription',
  description: 'Registers a new webhook endpoint for the organization. The returned `secret` is a write-once signing secret — store it securely, it will not be shown again.',
  tags: ['Webhooks'],
  security: webhookSecurity,
  parameters: [orgIdQueryParam],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: CreateWebhookRequestSchema } },
    },
  },
  responses: {
    201: jsonResponse('Webhook subscription created', CreateWebhookResponseSchema),
    400: webhookError,
    401: webhookError,
    403: webhookError,
    422: webhookError,
  },
})

// GET /api/webhooks
registry.registerPath({
  method: 'get',
  path: '/api/webhooks',
  operationId: 'listWebhookSubscriptions',
  summary: 'List webhook subscriptions for an organization',
  tags: ['Webhooks'],
  security: webhookSecurity,
  parameters: [orgIdQueryParam],
  responses: {
    200: jsonResponse('Webhook subscriptions', z.object({ subscriptions: z.array(WebhookSubscriptionSchema) })),
    400: webhookError,
    401: webhookError,
    403: webhookError,
  },
})

// GET /api/webhooks/:id
registry.registerPath({
  method: 'get',
  path: '/api/webhooks/{id}',
  operationId: 'getWebhookSubscription',
  summary: 'Get a webhook subscription',
  tags: ['Webhooks'],
  security: webhookSecurity,
  parameters: [webhookIdParam, orgIdQueryParam],
  responses: {
    200: jsonResponse('Webhook subscription', z.object({ subscription: WebhookSubscriptionSchema })),
    400: webhookError,
    401: webhookError,
    403: webhookError,
    404: webhookError,
  },
})

// POST /api/webhooks/:id/rotate-secret
registry.registerPath({
  method: 'post',
  path: '/api/webhooks/{id}/rotate-secret',
  operationId: 'rotateWebhookSecret',
  summary: 'Rotate the signing secret for a webhook subscription',
  description: 'Generates a new HMAC-SHA256 signing secret. The old secret remains valid during a grace window to allow in-flight deliveries to verify. The returned `secret` is write-once — store it securely.',
  tags: ['Webhooks'],
  security: webhookSecurity,
  parameters: [webhookIdParam, orgIdQueryParam],
  responses: {
    200: jsonResponse('Signing secret rotated', z.object({
      secret: z.string().openapi({ description: 'New signing secret. Write-once/sensitive — store securely.' }),
      subscription: WebhookSubscriptionSchema,
    })),
    400: webhookError,
    401: webhookError,
    403: webhookError,
    404: webhookError,
  },
})

// DELETE /api/webhooks/:id
registry.registerPath({
  method: 'delete',
  path: '/api/webhooks/{id}',
  operationId: 'deleteWebhookSubscription',
  summary: 'Delete a webhook subscription',
  description: 'Removes the subscription. Only subscriptions belonging to the caller\'s organization can be deleted.',
  tags: ['Webhooks'],
  security: webhookSecurity,
  parameters: [webhookIdParam, orgIdQueryParam],
  responses: {
    200: jsonResponse('Subscription deleted', z.object({ deleted: z.boolean() })),
    400: webhookError,
    401: webhookError,
    403: webhookError,
    404: webhookError,
  },
})

// ==================== ADMIN WEBHOOK ROUTES ====================
// Routes from src/routes/adminWebhooks.ts, mounted at /api/admin/webhooks.
// Security: bearerAuth + admin RBAC.

const adminWebhookSecurity = [{ bearerAuth: [] }]
const adminWebhookIdParam = {
  name: 'id',
  in: 'path' as const,
  required: true,
  schema: { type: 'string' as const, format: 'uuid' },
  description: 'Subscriber or dead-letter UUID',
}
const adminWebhookError = jsonResponse('Request failed', ErrorEnvelope)

// GET /api/admin/webhooks/dead-letters
registry.registerPath({
  method: 'get',
  path: '/api/admin/webhooks/dead-letters',
  operationId: 'adminListWebhookDeadLetters',
  summary: 'List webhook dead-letter entries',
  tags: ['Admin Webhooks'],
  security: adminWebhookSecurity,
  parameters: [
    { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 50 } },
    { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, default: 0 } },
    { name: 'subscriber_id', in: 'query', schema: { type: 'string' } },
  ],
  responses: {
    200: jsonResponse('Dead-letter list', z.object({
      webhook_dead_letters: z.array(WebhookDeadLetterSchema),
      count: z.number().int(),
      total: z.number().int(),
      limit: z.number().int(),
      offset: z.number().int(),
      has_more: z.boolean(),
    })),
    401: adminWebhookError,
    403: adminWebhookError,
  },
})

// POST /api/admin/webhooks/dead-letters/:id/replay
registry.registerPath({
  method: 'post',
  path: '/api/admin/webhooks/dead-letters/{id}/replay',
  operationId: 'adminReplayWebhookDeadLetter',
  summary: 'Replay a single dead-letter entry',
  tags: ['Admin Webhooks'],
  security: adminWebhookSecurity,
  parameters: [adminWebhookIdParam],
  responses: {
    202: jsonResponse('Dead letter replayed', z.object({ replayed: z.boolean() })),
    401: adminWebhookError,
    403: adminWebhookError,
    404: adminWebhookError,
  },
})

// POST /api/admin/webhooks/subscribers
registry.registerPath({
  method: 'post',
  path: '/api/admin/webhooks/subscribers',
  operationId: 'adminUpsertWebhookSubscriber',
  summary: 'Upsert a webhook subscriber (admin)',
  description: 'Idempotent upsert keyed on (organization_id, url). Delivery history is preserved across re-registrations. Secret is never returned.',
  tags: ['Admin Webhooks'],
  security: adminWebhookSecurity,
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({
            organization_id: z.string(),
            url: z.string().url(),
            secret: z.string().openapi({ description: 'Signing secret. Write-once/sensitive — not returned in responses.' }),
            events: z.array(z.string()).optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: jsonResponse('Subscriber upserted', AdminWebhookSubscriberSchema),
    400: adminWebhookError,
    401: adminWebhookError,
    403: adminWebhookError,
    422: adminWebhookError,
  },
})

// GET /api/admin/webhooks/subscribers
registry.registerPath({
  method: 'get',
  path: '/api/admin/webhooks/subscribers',
  operationId: 'adminListWebhookSubscribers',
  summary: 'List webhook subscribers for an organization (admin)',
  tags: ['Admin Webhooks'],
  security: adminWebhookSecurity,
  parameters: [
    { name: 'organization_id', in: 'query', required: true, schema: { type: 'string' } },
  ],
  responses: {
    200: jsonResponse('Subscriber list', z.object({ subscribers: z.array(AdminWebhookSubscriberSchema) })),
    400: adminWebhookError,
    401: adminWebhookError,
    403: adminWebhookError,
  },
})

// POST /api/admin/webhooks/subscribers/:id/rotate-secret
registry.registerPath({
  method: 'post',
  path: '/api/admin/webhooks/subscribers/{id}/rotate-secret',
  operationId: 'adminRotateWebhookSubscriberSecret',
  summary: 'Rotate the signing secret for a subscriber (admin)',
  description: 'The previous secret is preserved during a grace window so in-flight deliveries continue to verify. Secret material is never returned.',
  tags: ['Admin Webhooks'],
  security: adminWebhookSecurity,
  parameters: [adminWebhookIdParam],
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({
            organization_id: z.string(),
            new_secret: z.string().openapi({ description: 'New signing secret. Write-once/sensitive — not returned in responses.' }),
          }),
        },
      },
    },
  },
  responses: {
    200: jsonResponse('Secret rotated', z.object({
      id: z.string().uuid(),
      rotated_at: z.string().datetime().nullable(),
    })),
    400: adminWebhookError,
    401: adminWebhookError,
    403: adminWebhookError,
    404: adminWebhookError,
  },
})

// GET /api/admin/webhooks/pause/status
registry.registerPath({
  method: 'get',
  path: '/api/admin/webhooks/pause/status',
  operationId: 'adminGetWebhookPauseStatus',
  summary: 'Get webhook delivery pause state',
  tags: ['Admin Webhooks'],
  security: adminWebhookSecurity,
  responses: {
    200: jsonResponse('Pause state', z.object({ paused: z.boolean() })),
    401: adminWebhookError,
    403: adminWebhookError,
  },
})

// POST /api/admin/webhooks/pause
registry.registerPath({
  method: 'post',
  path: '/api/admin/webhooks/pause',
  operationId: 'adminPauseWebhookDelivery',
  summary: 'Pause all webhook delivery',
  description: 'Halts outbound webhook delivery. Events continue to accumulate in the outbox. Idempotent.',
  tags: ['Admin Webhooks'],
  security: adminWebhookSecurity,
  responses: {
    200: jsonResponse('Delivery paused', z.object({ paused: z.boolean() })),
    401: adminWebhookError,
    403: adminWebhookError,
  },
})

// POST /api/admin/webhooks/resume
registry.registerPath({
  method: 'post',
  path: '/api/admin/webhooks/resume',
  operationId: 'adminResumeWebhookDelivery',
  summary: 'Resume webhook delivery',
  description: 'Re-enables outbound webhook delivery and drains the outbox backlog. Idempotent.',
  tags: ['Admin Webhooks'],
  security: adminWebhookSecurity,
  responses: {
    200: jsonResponse('Delivery resumed', z.object({ paused: z.boolean() })),
    401: adminWebhookError,
    403: adminWebhookError,
  },
})

// POST /api/admin/webhooks/:id/replay
registry.registerPath({
  method: 'post',
  path: '/api/admin/webhooks/{id}/replay',
  operationId: 'adminReplayWebhookWindow',
  summary: 'Replay dead-letter entries for a subscriber within a time window',
  description: 'Rate-bounded: max 500 events per request by default. Idempotent via `replay_marker`.',
  tags: ['Admin Webhooks'],
  security: adminWebhookSecurity,
  parameters: [adminWebhookIdParam],
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({
            start_time: z.string().datetime().openapi({ description: 'ISO 8601 window start (inclusive)' }),
            end_time: z.string().datetime().openapi({ description: 'ISO 8601 window end (exclusive)' }),
            replay_marker: z.string().optional().openapi({ description: 'Idempotency key — re-using returns cached result' }),
            max_events: z.number().int().positive().optional().openapi({ description: 'Cap on events replayed (default 500)' }),
          }),
        },
      },
    },
  },
  responses: {
    200: jsonResponse('Replay complete', z.object({
      replayed: z.boolean(),
      count: z.number().int(),
      success_count: z.number().int(),
      failure_count: z.number().int(),
      replay_marker: z.string().optional(),
    })),
    400: adminWebhookError,
    401: adminWebhookError,
    403: adminWebhookError,
    404: adminWebhookError,
  },
})

// GET /api/admin/webhooks/egress-allowlist
registry.registerPath({
  method: 'get',
  path: '/api/admin/webhooks/egress-allowlist',
  operationId: 'adminListEgressAllowlist',
  summary: 'List egress allowlist entries for an organization',
  tags: ['Admin Webhooks'],
  security: adminWebhookSecurity,
  parameters: [
    { name: 'organization_id', in: 'query', required: true, schema: { type: 'string' } },
  ],
  responses: {
    200: jsonResponse('Egress allowlist', z.object({ egress_allowlist: z.array(EgressAllowlistEntrySchema) })),
    400: adminWebhookError,
    401: adminWebhookError,
    403: adminWebhookError,
  },
})

// POST /api/admin/webhooks/egress-allowlist
registry.registerPath({
  method: 'post',
  path: '/api/admin/webhooks/egress-allowlist',
  operationId: 'adminAddEgressAllowlistEntry',
  summary: 'Add a host to an org\'s egress allowlist',
  description: 'Idempotent. Webhooks targeting URLs whose host is not on the allowlist are rejected at creation time.',
  tags: ['Admin Webhooks'],
  security: adminWebhookSecurity,
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({
            organization_id: z.string(),
            host: z.string().openapi({ example: 'api.partner.com' }),
          }),
        },
      },
    },
  },
  responses: {
    201: jsonResponse('Entry added', EgressAllowlistEntrySchema),
    400: adminWebhookError,
    401: adminWebhookError,
    403: adminWebhookError,
  },
})

// DELETE /api/admin/webhooks/egress-allowlist
registry.registerPath({
  method: 'delete',
  path: '/api/admin/webhooks/egress-allowlist',
  operationId: 'adminRemoveEgressAllowlistEntry',
  summary: 'Remove a host from an org\'s egress allowlist',
  tags: ['Admin Webhooks'],
  security: adminWebhookSecurity,
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({
            organization_id: z.string(),
            host: z.string().openapi({ example: 'api.partner.com' }),
          }),
        },
      },
    },
  },
  responses: {
    200: jsonResponse('Entry removed', z.object({ removed: z.boolean() })),
    400: adminWebhookError,
    401: adminWebhookError,
    403: adminWebhookError,
    404: adminWebhookError,
  },
})

// GET /api/admin/webhooks/:id/stats
registry.registerPath({
  method: 'get',
  path: '/api/admin/webhooks/{id}/stats',
  operationId: 'adminGetWebhookSubscriberStats',
  summary: 'Get delivery analytics for a webhook subscriber',
  description: 'Aggregated delivery stats over a configurable time window (max 72 h).',
  tags: ['Admin Webhooks'],
  security: adminWebhookSecurity,
  parameters: [
    adminWebhookIdParam,
    { name: 'window', in: 'query', schema: { type: 'string', default: '24h' }, description: 'Time window, e.g. "1h", "24h", "72h", "3d"' },
  ],
  responses: {
    200: jsonResponse('Subscriber delivery stats', SubscriberDeliveryStatsSchema),
    400: adminWebhookError,
    401: adminWebhookError,
    403: adminWebhookError,
    404: adminWebhookError,
  },
})

// PATCH /api/admin/webhooks/subscribers/:id/field-policy
registry.registerPath({
  method: 'patch',
  path: '/api/admin/webhooks/subscribers/{id}/field-policy',
  operationId: 'adminUpdateWebhookSubscriberFieldPolicy',
  summary: 'Update the field masking policy for a subscriber',
  description: 'Controls which payload fields are included in webhook deliveries and whether PII is stripped.',
  tags: ['Admin Webhooks'],
  security: adminWebhookSecurity,
  parameters: [adminWebhookIdParam],
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({
            organization_id: z.string(),
            field_policy: FieldPolicySchema,
          }),
        },
      },
    },
  },
  responses: {
    200: jsonResponse('Field policy updated', z.object({
      id: z.string().uuid(),
      field_policy: FieldPolicySchema,
    })),
    400: adminWebhookError,
    401: adminWebhookError,
    403: adminWebhookError,
    404: adminWebhookError,
  },
})

export function generateOpenApiSpec() {
  const generator = new OpenApiGeneratorV31(registry.definitions)

  return generator.generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'Disciplr API',
      version: '0.1.0',
      description: 'API documentation for Disciplr backend',
    },
    servers: [{ url: '/api' }],
    security: [],
  })
}
