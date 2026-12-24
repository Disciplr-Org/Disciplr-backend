import {
  OpenApiGeneratorV31,
  OpenAPIRegistry,
  extendZodWithOpenApi,
} from '@asteasolutions/zod-to-openapi'
import { z } from 'zod'
import {
  registerSchema,
  loginSchema,
  refreshSchema,
  logoutSchema,
  userRoleUpdateSchema,
  webauthnAssertSchema,
} from '../lib/validation.js'
import { ApiScope } from '../types/auth.js'
import {
  apiKeyIdParamSchema,
  createApiKeySchema,
  oauthTokenRequestSchema,
} from '../lib/apiCredentialSchemas.js'
import { milestoneSchema } from '../services/vaultValidation.js'
import { DISPUTE_RESOLUTION_TARGETS } from '../types/vault.js'
import type { NotificationCategory, NotificationChannel } from '../models/notificationPreferences.js'
import { isValidTimeFormat, isValidTimezone } from '../utils/quietHours.js'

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

registry.registerComponent('securitySchemes', 'metricsAuth', {
  type: 'http',
  scheme: 'bearer',
  description: 'Prometheus scrape bearer token (METRICS_TOKEN) or IP allowlist (METRICS_ALLOWLIST)',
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
const DeepHealthResponse = registry.register('DeepHealthResponse', z.object({
  status: z.enum(['ok', 'degraded', 'error']).openapi({ example: 'ok' }),
  timestamp: z.string().datetime(),
  uptime: z.number(),
  details: z.record(z.string(), z.unknown()),
}))

const SecurityHealthResponse = registry.register('SecurityHealthResponse', z.object({
  timestamp: z.string().datetime(),
  privacy: z.object({
    categoryCounts: z.record(z.string(), z.number()),
  }).optional(),
  deferredReminders: z.object({
    pendingCount: z.number().nullable(),
    dueCount: z.number().nullable(),
    error: z.string().optional(),
  }).optional(),
}).passthrough())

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

registry.registerPath({
  method: 'get',
  path: '/api/health/deep',
  summary: 'Deep API health check',
  description: 'Checks database, migrations, job system, Horizon listener, schedulers, and Soroban RPC pool.',
  tags: ['Health'],
  responses: {
    200: jsonResponse('All components healthy (status: ok)', DeepHealthResponse),
    207: jsonResponse('One or more components degraded (status: degraded)', DeepHealthResponse),
    503: jsonResponse('One or more critical components down (status: error)', DeepHealthResponse),
  },
})

registry.registerPath({
  method: 'get',
  path: '/api/health/security',
  summary: 'Get security and abuse-detection telemetry (admin only)',
  tags: ['Health'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: jsonResponse('Security telemetry snapshot', SecurityHealthResponse),
    401: jsonResponse('Unauthorized', ErrorEnvelope),
    403: jsonResponse('Forbidden (admin role required)', ErrorEnvelope),
  },
})

registry.registerPath({
  method: 'get',
  path: '/api/metrics',
  summary: 'Prometheus metrics scrape endpoint',
  description: 'Returns Prometheus text exposition format. Authenticated via metricsAuth (METRICS_TOKEN bearer token or METRICS_ALLOWLIST IP).',
  tags: ['Health'],
  security: [{ metricsAuth: [] }],
  responses: {
    200: {
      description: 'Prometheus metrics in text/plain exposition format',
      content: {
        'text/plain': {
          schema: z.string(),
        },
      },
    },
    401: jsonResponse('Unauthorized: invalid/missing metrics token or IP not allowlisted', ErrorEnvelope),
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

registry.registerPath({
  method: 'post',
  path: '/api/auth/refresh',
  operationId: 'refreshAuthToken',
  summary: 'Rotate a refresh token',
  description:
    'Exchanges a valid refresh token for a new access/refresh token pair. Presenting a reused or ' +
    'revoked refresh token triggers refresh-token family revocation and returns 401.',
  tags: ['Auth'],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: refreshSchema } },
    },
  },
  responses: {
    200: jsonResponse(
      'Token pair rotated',
      z.object({ accessToken: z.string(), refreshToken: z.string() }),
    ),
    400: jsonResponse('Request validation failed', ErrorEnvelope),
    401: jsonResponse(
      'Invalid, expired, reused, or revoked refresh token; the whole refresh-token family is revoked',
      ErrorEnvelope,
    ),
    429: jsonResponse('Request rate limit exceeded', ErrorEnvelope),
    503: jsonResponse('Database operation failed', ErrorEnvelope),
  },
})

registry.registerPath({
  method: 'post',
  path: '/api/auth/logout',
  operationId: 'logoutAuthSession',
  summary: 'Log out the current session',
  description:
    'Revokes the current access-token session and, when a refreshToken is supplied, its refresh-token family. ' +
    'Repeating the request is safe.',
  tags: ['Auth'],
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      required: false,
      content: { 'application/json': { schema: logoutSchema } },
    },
  },
  responses: {
    200: jsonResponse('Successfully logged out', z.object({ message: z.string() })),
    400: jsonResponse('Request validation failed', ErrorEnvelope),
    401: jsonResponse('Missing, invalid, or expired bearer token', ErrorEnvelope),
  },
})

registry.registerPath({
  method: 'post',
  path: '/api/auth/logout-all',
  operationId: 'logoutAllAuthSessions',
  summary: 'Log out all sessions for the current user',
  description: 'Revokes every access-token session and refresh token owned by the authenticated user.',
  tags: ['Auth'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: jsonResponse('Successfully logged out from all devices', z.object({ message: z.string() })),
    401: jsonResponse('Missing, invalid, or expired bearer token', ErrorEnvelope),
  },
})

registry.registerPath({
  method: 'post',
  path: '/api/auth/webauthn/challenge',
  operationId: 'createWebAuthnStepUpChallenge',
  summary: 'Issue a WebAuthn step-up challenge',
  description:
    'Issues a single-use UUID nonce for step-up authentication. Submit it with a WebAuthn assertion ' +
    'to receive an X-Step-Up-Session-Id for step-up-protected routes.',
  tags: ['Auth'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: jsonResponse(
      'Step-up challenge issued',
      z.object({
        nonce: z.string().uuid(),
        expiresAt: z.number().int().describe('Challenge expiry as epoch milliseconds'),
        ttlSeconds: z.number().int(),
        challenge: z.literal('webauthn-step-up'),
      }),
    ),
    401: jsonResponse('Missing, invalid, or expired bearer token', ErrorEnvelope),
  },
})

registry.registerPath({
  method: 'post',
  path: '/api/auth/webauthn/assert',
  operationId: 'verifyWebAuthnStepUpAssertion',
  summary: 'Verify a WebAuthn step-up assertion',
  description:
    'Validates the assertion against webauthnAssertSchema: `nonce` must be a UUID; `credentialId` must be ' +
    '16–1024 characters matching `^[A-Za-z0-9_-]+$`; `publicKey` must be 1–8192 characters.',
  tags: ['Auth'],
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: webauthnAssertSchema } },
    },
  },
  responses: {
    200: jsonResponse('Assertion accepted', z.object({ success: z.literal(true) })),
    400: jsonResponse('Missing WebAuthn assertion data', ErrorEnvelope),
    401: jsonResponse('Missing bearer token or invalid/expired step-up assertion', ErrorEnvelope),
  },
})

registry.registerPath({
  method: 'post',
  path: '/api/auth/users/{id}/role',
  operationId: 'updateUserRoleWithStepUp',
  summary: 'Change another user’s role (admin only, step-up required)',
  description:
    'Admin-only. Requires a valid step-up session via the `X-Step-Up-Session-Id` header (or `stepUpSessionId` ' +
    'in the JSON body). Only changes are audited; requesting the role the user already has is a no-op that ' +
    'returns 200 with `idempotent: true` and `auditLogId: null`.',
  tags: ['Auth'],
  security: [{ bearerAuth: [] }],
  parameters: [
    {
      name: 'id',
      in: 'path',
      required: true,
      schema: { type: 'string', format: 'uuid' },
      description: 'Target user id (must not be the caller)',
    },
    {
      name: 'X-Step-Up-Session-Id',
      in: 'header',
      required: false,
      schema: { type: 'string' },
      description:
        'Step-up session id from POST /api/auth/webauthn/assert. Read by requireStepUp; may alternatively be ' +
        'supplied as `stepUpSessionId` in the JSON body. Missing or invalid step-up returns 401 with ' +
        '`stepUpRequired: true`.',
    },
  ],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: userRoleUpdateSchema } },
    },
  },
  responses: {
    200: jsonResponse(
      'Role updated, or unchanged no-op (`idempotent: true`, `auditLogId: null`)',
      z.object({
        user: z.object({
          id: z.string(),
          role: z.enum(['USER', 'VERIFIER', 'ADMIN']),
          lastLoginAt: z.string().nullable(),
        }),
        auditLogId: z.string().nullable(),
        idempotent: z.literal(true).optional(),
      }),
    ),
    400: jsonResponse(
      'Invalid id or role, attempt to change own role, or concurrent role modification',
      ErrorEnvelope,
    ),
    401: jsonResponse(
      'Missing/invalid bearer token or step-up authentication required (`stepUpRequired: true`)',
      z.union([
        z.object({
          error: z.string(),
          challenge: z.string(),
          stepUpRequired: z.literal(true),
        }),
        ErrorEnvelope,
      ]),
    ),
    403: jsonResponse('Admin role required', ErrorEnvelope),
    404: jsonResponse('Target user not found', ErrorEnvelope),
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

// Vault detail, update, timeline, cancel, dispute and user routes
const vaultIdPathParameter = {
  name: 'id',
  in: 'path' as const,
  required: true,
  schema: { type: 'string' as const, format: 'uuid' },
  description: 'Vault identifier',
}
const ifNoneMatchHeader = {
  name: 'If-None-Match',
  in: 'header' as const,
  required: false,
  schema: { type: 'string' as const },
  description: 'ETag previously returned by GET /api/vaults/{id}; a matching value returns 304.',
}
const xVaultRevisionHeader = {
  name: 'X-Vault-Revision',
  in: 'header' as const,
  required: true,
  schema: { type: 'string' as const },
  description: 'Current vault revision used for optimistic concurrency control.',
}
const VaultStringErrorSchema = z.object({ error: z.string() })
const vaultStringError = (description: string) => jsonResponse(description, VaultStringErrorSchema)
const vaultError = jsonResponse('Request failed', ErrorEnvelope)
const VaultUpdateRequestSchema = z.object({
  amount: z.string().optional(),
  startDate: z.string().datetime().optional(),
  endDate: z.string().datetime().optional(),
  verifier: z.string().optional(),
  successDestination: z.string().optional(),
  failureDestination: z.string().optional(),
  creator: z.string().optional(),
  status: z.enum(['draft', 'active', 'completed', 'failed', 'cancelled', 'disputed']).optional(),
})
const DisputeResolutionRequestSchema = z.object({
  target: z.enum(DISPUTE_RESOLUTION_TARGETS),
})
const VaultTimelineItemSchema = z.object({
  timestamp: z.string().datetime(),
  data: z.record(z.string(), z.unknown()),
})

registry.registerPath({
  method: 'get',
  path: '/api/vaults/{id}',
  operationId: 'getVaultById',
  summary: 'Get a vault by ID',
  description:
    'Returns the vault and an ETag header. Send the ETag back in If-None-Match to receive 304 when unchanged. ' +
    'Returns 404 when the caller cannot read the vault.',
  tags: ['Vaults'],
  security: [{ bearerAuth: [] }],
  parameters: [vaultIdPathParameter, ifNoneMatchHeader],
  responses: {
    200: {
      description: 'Vault details',
      headers: {
        ETag: {
          description: 'Opaque validator for the current vault state.',
          schema: { type: 'string' },
        },
      },
      content: { 'application/json': { schema: VaultSchema } },
    },
    304: {
      description: 'Not modified; the If-None-Match validator matches the current ETag',
    },
    400: vaultError,
    401: vaultError,
    404: vaultStringError('Vault not found or not readable by the caller'),
    500: vaultStringError('Failed to fetch vault'),
  },
})

registry.registerPath({
  method: 'patch',
  path: '/api/vaults/{id}',
  operationId: 'updateVaultById',
  summary: 'Update a vault with optimistic locking',
  description: 'Requires the current revision in X-Vault-Revision. Returns 409 when the revision is stale.',
  tags: ['Vaults'],
  security: [{ bearerAuth: [] }],
  parameters: [vaultIdPathParameter, xVaultRevisionHeader],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: VaultUpdateRequestSchema } },
    },
  },
  responses: {
    200: jsonResponse('Vault updated', VaultSchema),
    400: vaultStringError('Missing X-Vault-Revision header, invalid vault id or invalid update payload'),
    401: vaultError,
    409: vaultStringError('Vault update conflict'),
    500: vaultStringError('Failed to update vault'),
  },
})

registry.registerPath({
  method: 'get',
  path: '/api/vaults/{id}/timeline',
  operationId: 'getVaultTimeline',
  summary: 'Get the audit and transaction timeline for a vault',
  tags: ['Vaults'],
  security: [{ bearerAuth: [] }],
  parameters: [vaultIdPathParameter],
  responses: {
    200: jsonResponse(
      'Vault timeline',
      z.object({ timeline: z.array(VaultTimelineItemSchema) }),
    ),
    400: vaultError,
    401: vaultError,
    404: vaultStringError('Vault not found or not readable by the caller'),
    500: vaultError,
  },
})

registry.registerPath({
  method: 'post',
  path: '/api/vaults/{id}/cancel',
  operationId: 'cancelVault',
  summary: 'Cancel a draft or active vault',
  description: 'Only the vault creator or an admin can cancel. Cancelling an already cancelled vault is idempotent.',
  tags: ['Vaults'],
  security: [{ bearerAuth: [] }],
  parameters: [vaultIdPathParameter],
  responses: {
    200: jsonResponse(
      'Vault cancelled',
      z.object({
        message: z.string(),
        id: z.string().uuid(),
        idempotent: z.boolean().optional(),
        vault: VaultSchema.optional(),
      }),
    ),
    400: vaultError,
    401: vaultError,
    403: vaultError,
    404: vaultError,
    409: vaultError,
    500: vaultError,
  },
})

registry.registerPath({
  method: 'post',
  path: '/api/vaults/{id}/dispute',
  operationId: 'disputeVault',
  summary: 'Place an active vault into disputed state',
  description: 'Admin-only. Blocks slash and claim until the dispute is resolved.',
  tags: ['Vaults'],
  security: [{ bearerAuth: [] }],
  parameters: [vaultIdPathParameter],
  responses: {
    200: jsonResponse(
      'Vault placed into disputed state',
      z.object({ message: z.string(), id: z.string().uuid() }),
    ),
    400: vaultError,
    401: vaultError,
    403: vaultError,
    404: vaultStringError('Vault not found'),
    409: vaultStringError('Vault cannot be disputed in its current state'),
  },
})

registry.registerPath({
  method: 'post',
  path: '/api/vaults/{id}/resolve-dispute',
  operationId: 'resolveVaultDispute',
  summary: 'Resolve a disputed vault',
  description: 'Admin-only. Transitions a disputed vault to the requested target status.',
  tags: ['Vaults'],
  security: [{ bearerAuth: [] }],
  parameters: [vaultIdPathParameter],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: DisputeResolutionRequestSchema } },
    },
  },
  responses: {
    200: jsonResponse(
      'Vault dispute resolved',
      z.object({ message: z.string(), id: z.string().uuid(), status: z.enum(DISPUTE_RESOLUTION_TARGETS) }),
    ),
    400: vaultStringError('Invalid target or invalid vault id'),
    401: vaultError,
    403: vaultError,
    404: vaultStringError('Vault not found'),
    409: vaultStringError('Vault is not in disputed state'),
  },
})

registry.registerPath({
  method: 'get',
  path: '/api/vaults/user/{address}',
  operationId: 'getUserVaults',
  summary: "List a user's vaults",
  description:
    'Admin-only or self-only. The address must be a valid Stellar G or M public key; non-self callers receive 403.',
  tags: ['Vaults'],
  security: [{ bearerAuth: [] }],
  parameters: [
    {
      name: 'address',
      in: 'path' as const,
      required: true,
      schema: { type: 'string' as const },
      description: 'Stellar G or M public key of the user',
    },
  ],
  responses: {
    200: jsonResponse('Vaults belonging to the user', z.array(VaultSchema)),
    400: vaultError,
    401: vaultError,
    403: vaultStringError('Caller is not the user and not an admin'),
    500: vaultStringError('Failed to fetch user vaults'),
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
const AnalyticsOverviewResponse = registry.register('AnalyticsOverviewResponse', z.object({
  generatedAt: z.string().datetime(),
  status: z.string().openapi({ example: 'ok' }),
}))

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

registry.registerPath({
  method: 'get',
  path: '/api/analytics/overview',
  summary: 'Get analytics overview',
  tags: ['Analytics'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: jsonResponse('Analytics overview', AnalyticsOverviewResponse),
    401: jsonResponse('Unauthorized', ErrorEnvelope),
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

// GET /api/jobs/depth
registry.registerPath({
  method: 'get',
  path: '/api/jobs/depth',
  summary: 'Get queue depth report (admin only)',
  tags: ['Jobs'],
  security: [{ bearerAuth: [] }],
  request: {
    query: z.object({
      staleLeaseMs: z.string().optional().openapi({ description: 'Optional positive integer stale lease threshold in ms' }),
    }),
  },
  responses: {
    200: {
      description: 'Queue depth report grouped by job type and state',
      content: { 'application/json': { schema: z.record(z.string(), z.unknown()) } },
    },
    400: jsonResponse('Invalid staleLeaseMs parameter', ErrorEnvelope),
    401: jsonResponse('Unauthorized', ErrorEnvelope),
    403: jsonResponse('Forbidden (admin role required)', ErrorEnvelope),
  },
})

// POST /api/jobs/sweep
registry.registerPath({
  method: 'post',
  path: '/api/jobs/sweep',
  summary: 'Sweep stale job leases (admin only)',
  tags: ['Jobs'],
  security: [{ bearerAuth: [] }],
  request: {
    query: z.object({
      staleLeaseMs: z.string().optional().openapi({ description: 'Optional positive integer stale lease threshold in ms' }),
    }),
  },
  responses: {
    200: {
      description: 'Stale lease sweep result',
      content: {
        'application/json': {
          schema: z.object({
            staleLeaseMs: z.number(),
            reclaimed: z.array(z.unknown()),
            deadLettered: z.array(z.unknown()),
          }).passthrough(),
        },
      },
    },
    400: jsonResponse('Invalid staleLeaseMs parameter', ErrorEnvelope),
    401: jsonResponse('Unauthorized', ErrorEnvelope),
    403: jsonResponse('Forbidden (admin role required)', ErrorEnvelope),
  },
})

// POST /api/jobs/{id}/retry
registry.registerPath({
  method: 'post',
  path: '/api/jobs/{id}/retry',
  summary: 'Retry a failed job (admin only)',
  tags: ['Jobs'],
  security: [{ bearerAuth: [] }],
  request: {
    params: z.object({ id: z.string() }),
    query: z.object({
      force: z.enum(['true', 'false']).optional(),
    }),
  },
  responses: {
    202: {
      description: 'Job queued for retry',
      content: {
        'application/json': {
          schema: z.object({
            retried: z.boolean(),
            job: z.record(z.string(), z.unknown()),
          }),
        },
      },
    },
    400: jsonResponse('Unable to retry job', ErrorEnvelope),
    401: jsonResponse('Unauthorized', ErrorEnvelope),
    403: jsonResponse('Forbidden (admin role required)', ErrorEnvelope),
    404: jsonResponse('Job not found', ErrorEnvelope),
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

// ==================== PRIVACY ROUTES ====================

const PrivacyExportRowsSchema = z.array(z.record(z.string(), z.unknown()))

export const PrivacyExportResponseSchema = registry.register(
  'PrivacyExportResponse',
  z.object({
    creator: z.string().openapi({ description: 'Creator the export was generated for', example: 'user_123' }),
    exportDate: z.string().datetime().openapi({ example: '2026-06-02T10:00:00.000Z' }),
    truncated: z.boolean().openapi({ description: 'True when any section hit the per-section row limit' }),
    data: z.object({
      vaults: PrivacyExportRowsSchema,
      notifications: PrivacyExportRowsSchema,
      notificationPreferences: z.object({
        user: z.record(z.string(), z.unknown()),
        organizations: PrivacyExportRowsSchema,
      }),
      memberships: PrivacyExportRowsSchema,
      invitations: PrivacyExportRowsSchema,
      apiKeys: PrivacyExportRowsSchema,
      sessions: PrivacyExportRowsSchema,
      auditEvents: PrivacyExportRowsSchema,
      truncated: z.boolean(),
      truncatedSections: z.array(z.string()).openapi({ description: 'Names of the sections that were truncated' }),
    }),
  }).openapi('PrivacyExportResponse'),
)

export const PrivacyAccountDeletionResponseSchema = registry.register(
  'PrivacyAccountDeletionResponse',
  z.object({
    message: z.string().openapi({ example: 'Account data has been deleted.' }),
    deletedCount: z.number().int().openapi({ description: 'Number of vaults deleted', example: 2 }),
    status: z.literal('success'),
  }).openapi('PrivacyAccountDeletionResponse'),
)

const privacyCreatorQuery = z.object({
  creator: z.string().min(1).openapi({
    description: 'Creator (user) ID. Must be the authenticated user unless the caller is an admin.',
    example: 'user_123',
  }),
})

const privacyErrorResponses = {
  400: jsonResponse('Missing required query parameter: creator', ErrorEnvelope),
  401: jsonResponse('Missing, invalid, or expired bearer token', z.object({ error: z.string() })),
  404: jsonResponse(
    'Creator not found. Non-owners receive the same response as for non-existent data, to resist enumeration.',
    ErrorEnvelope,
  ),
  429: { description: 'Rate limit exceeded' },
  500: jsonResponse('Unexpected server error', ErrorEnvelope),
}

// GET /api/privacy/export
registry.registerPath({
  method: 'get',
  path: '/api/privacy/export',
  summary: 'Export all personal data held for a creator',
  tags: ['Privacy'],
  security: [{ bearerAuth: [] }],
  request: { query: privacyCreatorQuery },
  responses: {
    200: jsonResponse('Personal data export', PrivacyExportResponseSchema),
    ...privacyErrorResponses,
  },
})

// DELETE /api/privacy/account
registry.registerPath({
  method: 'delete',
  path: '/api/privacy/account',
  summary: 'Erase account data for a creator',
  tags: ['Privacy'],
  security: [{ bearerAuth: [] }],
  request: { query: privacyCreatorQuery },
  responses: {
    200: jsonResponse('Account data deleted', PrivacyAccountDeletionResponseSchema),
    ...privacyErrorResponses,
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

// ==================== ORG MEMBERS & INVITATIONS ====================
// Routes from src/routes/orgMembers.ts, mounted at /api/organizations
// (aliases: /api/orgs, /api/v1/organizations, /api/v1/orgs).
// Bodies mirror the inline validation in the router (it does not use zod yet).

const OrgMemberRole = z.enum(['owner', 'admin', 'member'])

const OrgMemberSchema = registry.register(
  'OrgMember',
  z.object({
    id: z.string(),
    user_id: z.string(),
    organization_id: z.string(),
    team_id: z.string().nullable().optional(),
    role: OrgMemberRole.openapi({ description: 'Organization role' }),
    created_at: z.string().datetime().optional(),
    updated_at: z.string().datetime().optional(),
  }),
)

const OrgMemberErrorResponse = z.union([ErrorEnvelope, OrgErrorResponse])

const orgMemberError = (description: string) => ({
  description,
  content: { 'application/json': { schema: OrgMemberErrorResponse } },
})

const INVITATION_ID_PARAM = {
  name: 'id',
  in: 'path' as const,
  required: true,
  schema: { type: 'string' as const, example: 'inv_123' },
  description: 'Invitation identifier',
}

const ORG_MEMBER_USER_ID_PARAM = {
  name: 'userId',
  in: 'path' as const,
  required: true,
  schema: { type: 'string' as const, example: 'user_123' },
  description: 'User identifier of the member',
}

const ORG_MEMBER_ALIAS_NOTE =
  'Also mounted under the `/api/orgs`, `/api/v1/organizations` and `/api/v1/orgs` prefixes.'

const orgMemberSecurity = [{ bearerAuth: [] }]

const AddOrgMemberRequestSchema = registry.register(
  'AddOrgMemberRequest',
  z.object({
    userId: z.string().min(1).openapi({ description: 'User to add to the organization' }),
    role: OrgMemberRole.optional().openapi({
      description: 'Role to assign; defaults to `member` when omitted or invalid',
      default: 'member',
    }),
  }),
)

const ChangeOrgMemberRoleRequestSchema = registry.register(
  'ChangeOrgMemberRoleRequest',
  z.object({
    role: OrgMemberRole.openapi({ description: 'New role for the member' }),
  }),
)

const TransferOrgOwnershipRequestSchema = registry.register(
  'TransferOrgOwnershipRequest',
  z.object({
    newOwnerId: z.string().min(1).openapi({ description: 'Existing member to promote to owner' }),
  }),
)

const CreateOrgInvitationRequestSchema = registry.register(
  'CreateOrgInvitationRequest',
  z.object({
    email: z.string().email().openapi({ description: 'Invitee email address' }),
    role: OrgMemberRole.optional().openapi({
      description: 'Role stored on the invitation; defaults to `member`',
      default: 'member',
    }),
  }),
)

const AcceptOrgInvitationRequestSchema = registry.register(
  'AcceptOrgInvitationRequest',
  z.object({
    token: z.string().min(1).openapi({ description: 'Raw one-time invitation token' }),
    userId: z.string().min(1).openapi({ description: 'User accepting the invitation' }),
  }),
)

const OrgMemberMutationResponseSchema = registry.register(
  'OrgMemberMutationResponse',
  z.object({
    orgId: z.string(),
    userId: z.string(),
    role: OrgMemberRole,
  }),
)

const OrgInvitationResponseSchema = registry.register(
  'OrgInvitationResponse',
  z.object({
    id: z.string(),
    orgId: z.string(),
    email: z.string(),
    role: OrgMemberRole,
    expiresAt: z.string().datetime(),
    token: z.string().openapi({ description: 'Raw one-time token; returned only on create/resend' }),
  }),
)

const OrgInvitationRevokedResponseSchema = registry.register(
  'OrgInvitationRevokedResponse',
  z.object({
    id: z.string(),
    orgId: z.string(),
    email: z.string(),
    revokedAt: z.string().datetime().nullable(),
  }),
)

// GET /api/organizations/:orgId/members
registry.registerPath({
  method: 'get',
  path: '/api/organizations/{orgId}/members',
  operationId: 'listOrgMembers',
  summary: 'List organization members',
  description:
    `Requires an authenticated caller with org role owner, admin or member (requireOrgAccess('owner', 'admin', 'member')). ${ORG_MEMBER_ALIAS_NOTE}`,
  tags: ['Organization Members'],
  security: orgMemberSecurity,
  parameters: [
    ORG_ID_PARAM,
    PAGE_PARAM,
    PAGE_SIZE_PARAM,
  ],
  responses: {
    200: {
      description: 'Paginated organization membership roster',
      content: {
        'application/json': {
          schema: z.object({
            members: z.array(OrgMemberSchema),
            pagination: z.object({
              page: z.number().int(),
              pageSize: z.number().int(),
              total: z.number().int(),
              totalPages: z.number().int(),
            }),
          }),
        },
      },
    },
    400: orgMemberError('Invalid page or pageSize'),
    401: orgMemberError('Authentication required'),
    403: orgMemberError('Caller is not a member of the organization'),
    404: orgMemberError('Organization not found'),
    500: orgMemberError('Failed to list members'),
  },
})

// POST /api/organizations/:orgId/members
registry.registerPath({
  method: 'post',
  path: '/api/organizations/{orgId}/members',
  operationId: 'addOrgMember',
  summary: 'Add an organization member',
  description:
    `Requires an authenticated caller with org role owner or admin (requireOrgAccess('owner', 'admin')). ${ORG_MEMBER_ALIAS_NOTE}`,
  tags: ['Organization Members'],
  security: orgMemberSecurity,
  parameters: [ORG_ID_PARAM],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: AddOrgMemberRequestSchema } },
    },
  },
  responses: {
    201: jsonResponse('Member added', OrgMemberMutationResponseSchema),
    400: orgMemberError('userId is required'),
    401: orgMemberError('Authentication required'),
    403: orgMemberError('Owner or admin role required'),
    404: orgMemberError('Organization not found'),
    409: orgMemberError('Conflict: user is already a member or membership could not be created'),
    500: orgMemberError('Unexpected server error'),
  },
})

// DELETE /api/organizations/:orgId/members/:userId
registry.registerPath({
  method: 'delete',
  path: '/api/organizations/{orgId}/members/{userId}',
  operationId: 'removeOrgMember',
  summary: 'Remove an organization member',
  description:
    `Requires an authenticated caller with org role owner or admin (requireOrgAccess('owner', 'admin')). Removing the last admin/owner is rejected. ${ORG_MEMBER_ALIAS_NOTE}`,
  tags: ['Organization Members'],
  security: orgMemberSecurity,
  parameters: [ORG_ID_PARAM, ORG_MEMBER_USER_ID_PARAM],
  responses: {
    200: {
      description: 'Member removed',
      content: {
        'application/json': {
          schema: z.object({
            message: z.string().openapi({ example: 'Member removed.' }),
            orgId: z.string(),
            userId: z.string(),
          }),
        },
      },
    },
    401: orgMemberError('Authentication required'),
    403: orgMemberError('Owner or admin role required'),
    404: orgMemberError('Organization or membership not found'),
    409: orgMemberError('Conflict: LastAdminError — cannot remove the last admin/owner of the organization'),
    422: orgMemberError('Unprocessable: LastAdminError or last-owner protection (current router mapping)'),
    500: orgMemberError('Unexpected server error'),
  },
})

// PATCH /api/organizations/:orgId/members/:userId/role
registry.registerPath({
  method: 'patch',
  path: '/api/organizations/{orgId}/members/{userId}/role',
  operationId: 'changeOrgMemberRole',
  summary: 'Change an organization member role',
  description:
    `Requires an authenticated caller with org role owner (requireOrgAccess('owner')). Demoting the last owner or last admin is rejected. ${ORG_MEMBER_ALIAS_NOTE}`,
  tags: ['Organization Members'],
  security: orgMemberSecurity,
  parameters: [ORG_ID_PARAM, ORG_MEMBER_USER_ID_PARAM],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: ChangeOrgMemberRoleRequestSchema } },
    },
  },
  responses: {
    200: jsonResponse('Member role updated', OrgMemberMutationResponseSchema),
    400: orgMemberError('role must be one of: owner, admin, member'),
    401: orgMemberError('Authentication required'),
    403: orgMemberError('Owner role required'),
    404: orgMemberError('Organization or membership not found'),
    409: orgMemberError('Conflict: LastAdminError — cannot demote the last admin/owner of the organization'),
    422: orgMemberError('Unprocessable: LastAdminError or last-owner protection (current router mapping)'),
    500: orgMemberError('Unexpected server error'),
  },
})

// POST /api/organizations/:orgId/transfer-ownership
registry.registerPath({
  method: 'post',
  path: '/api/organizations/{orgId}/transfer-ownership',
  operationId: 'transferOrgOwnership',
  summary: 'Transfer organization ownership',
  description:
    `Requires an authenticated caller with org role owner (requireOrgAccess('owner')). Promotes the target member to owner and demotes the caller to admin. ${ORG_MEMBER_ALIAS_NOTE}`,
  tags: ['Organization Members'],
  security: orgMemberSecurity,
  parameters: [ORG_ID_PARAM],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: TransferOrgOwnershipRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Ownership transferred',
      content: {
        'application/json': {
          schema: z.object({
            message: z.string().openapi({ example: 'Ownership transferred.' }),
            orgId: z.string(),
            newOwnerId: z.string(),
          }),
        },
      },
    },
    400: orgMemberError('newOwnerId is required'),
    401: orgMemberError('Authentication required'),
    403: orgMemberError('Owner role required'),
    404: orgMemberError('Organization not found'),
    422: orgMemberError('Caller is not an owner or target user is not a member of the organization'),
    500: orgMemberError('Unexpected server error'),
  },
})

// POST /api/organizations/:orgId/invitations
registry.registerPath({
  method: 'post',
  path: '/api/organizations/{orgId}/invitations',
  operationId: 'createOrgInvitation',
  summary: 'Create an organization invitation',
  description:
    `Requires an authenticated caller with org role owner or admin (requireOrgAccess('owner', 'admin')). Issues a one-time token valid for 7 days; the raw token is returned only here and on resend. ${ORG_MEMBER_ALIAS_NOTE}`,
  tags: ['Organization Members'],
  security: orgMemberSecurity,
  parameters: [ORG_ID_PARAM],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: CreateOrgInvitationRequestSchema } },
    },
  },
  responses: {
    201: jsonResponse('Invitation created', OrgInvitationResponseSchema),
    400: orgMemberError('A valid email is required'),
    401: orgMemberError('Authentication required'),
    403: orgMemberError('Owner or admin role required'),
    404: orgMemberError('Organization not found'),
    500: orgMemberError('Failed to create invitation'),
  },
})

// POST /api/organizations/:orgId/invitations/:id/resend
registry.registerPath({
  method: 'post',
  path: '/api/organizations/{orgId}/invitations/{id}/resend',
  operationId: 'resendOrgInvitation',
  summary: 'Resend an organization invitation',
  description:
    `Requires an authenticated caller with org role owner or admin (requireOrgAccess('owner', 'admin')). Issues a fresh token and expiry for a pending invitation; accepted invitations cannot be resent. ${ORG_MEMBER_ALIAS_NOTE}`,
  tags: ['Organization Members'],
  security: orgMemberSecurity,
  parameters: [ORG_ID_PARAM, INVITATION_ID_PARAM],
  responses: {
    200: jsonResponse('Invitation resent with a fresh token', OrgInvitationResponseSchema),
    401: orgMemberError('Authentication required'),
    403: orgMemberError('Owner or admin role required'),
    404: orgMemberError('Invitation not found (InvitationNotFoundError)'),
    409: orgMemberError('Accepted invitation cannot be resent (InvitationAcceptedError)'),
    500: orgMemberError('Failed to resend invitation'),
  },
})

// DELETE /api/organizations/:orgId/invitations/:id
registry.registerPath({
  method: 'delete',
  path: '/api/organizations/{orgId}/invitations/{id}',
  operationId: 'revokeOrgInvitation',
  summary: 'Revoke an organization invitation',
  description:
    `Requires an authenticated caller with org role owner or admin (requireOrgAccess('owner', 'admin')). Revokes a pending invitation; accepted invitations are immutable. ${ORG_MEMBER_ALIAS_NOTE}`,
  tags: ['Organization Members'],
  security: orgMemberSecurity,
  parameters: [ORG_ID_PARAM, INVITATION_ID_PARAM],
  responses: {
    200: jsonResponse('Invitation revoked', OrgInvitationRevokedResponseSchema),
    401: orgMemberError('Authentication required'),
    403: orgMemberError('Owner or admin role required'),
    404: orgMemberError('Invitation not found (InvitationNotFoundError)'),
    409: orgMemberError('Accepted invitation cannot be revoked (InvitationAcceptedError)'),
    500: orgMemberError('Failed to revoke invitation'),
  },
})

// POST /api/organizations/:orgId/invitations/accept
registry.registerPath({
  method: 'post',
  path: '/api/organizations/{orgId}/invitations/accept',
  operationId: 'acceptOrgInvitation',
  summary: 'Accept an organization invitation',
  description:
    `Accepts an invitation using the raw token and userId in the body; the role is taken from the stored invitation. No requireOrgAccess/requireOrgRole check is applied by the router (token-based acceptance). ${ORG_MEMBER_ALIAS_NOTE}`,
  tags: ['Organization Members'],
  security: orgMemberSecurity,
  parameters: [ORG_ID_PARAM],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: AcceptOrgInvitationRequestSchema } },
    },
  },
  responses: {
    200: jsonResponse('Invitation accepted', OrgMemberMutationResponseSchema),
    400: orgMemberError('token and userId are required, or invitation token is invalid or expired'),
    401: orgMemberError('Authentication required'),
    403: orgMemberError('Forbidden — no org-role requirement is enforced on this route'),
    404: orgMemberError('Organization not found'),
    409: orgMemberError('Invitation already accepted or membership already exists'),
    500: orgMemberError('Unexpected server error'),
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

const apiKeyUsageOperation = {
  method: 'get' as const,
  path: '/api/orgs/{orgId}/api-keys/usage',
  operationId: 'getOrgApiKeyUsage',
  summary: 'Get API key usage for an organization',
  tags: ['API Keys'],
  security: [{ bearerAuth: [] }],
  servers: [{ url: '/' }],
  request: {
    params: z.object({ orgId: z.string().uuid() }),
  },
  responses: {
    200: jsonResponse('API key usage metrics for the organization', z.object({
      usage: z.array(z.object({
        id: z.string(),
        label: z.string(),
        scopes: z.array(z.nativeEnum(ApiScope)),
        createdAt: z.string().datetime(),
        revokedAt: z.string().datetime().nullable(),
        expiresAt: z.string().datetime().nullable(),
        lastUsedAt: z.string().datetime().nullable(),
        requestCount: z.number().int(),
        lastIp: z.string().nullable(),
      })),
    })),
    401: unauthorized,
    403: jsonResponse('Caller is not an organization owner or admin', ErrorEnvelope),
    404: jsonResponse('Organization not found', ErrorEnvelope),
    500: unexpectedError,
  },
}

registry.registerPath({
  ...apiKeyUsageOperation,
  operationId: `${apiKeyUsageOperation.operationId}Legacy`,
  deprecated: true,
})
registry.registerPath({
  ...apiKeyUsageOperation,
  path: apiKeyUsageOperation.path.replace('/api/', '/api/v1/'),
})

const adminVaultReplayOperation = {
  method: 'post' as const,
  path: '/api/admin/vaults/{id}/replay-events',
  operationId: 'replayVaultEvents',
  summary: 'Replay webhook events for a vault',
  description: 'Requires JWT authentication and the ADMIN role. Requests are rate limited.',
  tags: ['Admin'],
  security: [{ bearerAuth: [] }],
  servers: [{ url: '/' }],
  request: {
    params: z.object({ id: z.string() }),
    body: {
      required: false,
      content: {
        'application/json': {
          schema: z.object({
            subscriber_id: z.string().optional(),
            limit: z.number().int().optional(),
            offset: z.number().int().optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: jsonResponse('Vault events replayed', z.object({
      replayed: z.literal(true),
      count: z.number().int(),
      has_more: z.boolean(),
      limit: z.number().int(),
      offset: z.number().int(),
    })),
    400: jsonResponse('Invalid replay parameters', stringError),
    401: unauthorized,
    403: jsonResponse('Caller is not an admin', ErrorEnvelope),
    429: rateLimited,
    500: jsonResponse('Vault event replay failed', stringError),
  },
}

registry.registerPath({
  ...adminVaultReplayOperation,
  operationId: `${adminVaultReplayOperation.operationId}Legacy`,
  deprecated: true,
})
registry.registerPath({
  ...adminVaultReplayOperation,
  path: adminVaultReplayOperation.path.replace('/api/', '/api/v1/'),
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

// ==================== ADMIN SECURITY & AUDIT LOGS ====================
// Routes from src/routes/admin.ts: dual-control confirmation tokens,
// step-up-guarded impersonation, and audit-log export / chain verification.

const ADMIN_CONFIRMATION_ACTIONS = [
  'horizon.cursor.reset',
  'embeddings.force_resync',
  'user.hard_delete',
  'user.soft_delete',
] as const

const ConfirmationActionSchema = z.enum(ADMIN_CONFIRMATION_ACTIONS).openapi({
  description:
    'Destructive action being authorized. Actions listed in DUAL_CONTROL_ACTIONS ' +
    '(default: user.hard_delete) require a second, different admin to approve.',
  example: 'user.hard_delete',
})

const PrepareConfirmationRequestSchema = registry.register(
  'PrepareConfirmationRequest',
  z.object({
    action: ConfirmationActionSchema,
    scope: z.string().optional().openapi({
      description: 'Optional resource identifier (for example a target user id) stored for the audit trail',
      example: 'user-123',
    }),
  }),
)

const PrepareConfirmationResponseSchema = registry.register(
  'PrepareConfirmationResponse',
  z.object({
    tokenId: z.string().uuid().openapi({
      description: 'Confirmation token id; pass it in x-confirmation-token (or confirmationToken in the body) to the guarded route',
    }),
    action: ConfirmationActionSchema,
    scope: z.string().nullable(),
    expiresAt: z.string().datetime().openapi({
      description: 'Expiry timestamp. Tokens live 5 minutes for single-control actions and 15 minutes for dual-control actions.',
    }),
    dualControlRequired: z.boolean().openapi({
      description: 'When true, a different admin must approve the token before it can be consumed.',
    }),
    approveUrl: z.string().optional().openapi({
      description: 'Present only when dualControlRequired is true; route to approve the token.',
      example: '/api/admin/confirm/approve/00000000-0000-0000-0000-000000000000',
    }),
  }),
)

const ApproveConfirmationResponseSchema = registry.register(
  'ApproveConfirmationResponse',
  z.object({
    tokenId: z.string(),
    action: z.string(),
    approvedBy: z.string().openapi({ description: 'Admin user id that approved the token (different from the preparer)' }),
    approvedAt: z.string().datetime(),
  }),
)

const AdminSecurityErrorResponseSchema = registry.register(
  'AdminSecurityErrorResponse',
  z.object({
    error: z.string().openapi({ example: 'self_approval_not_allowed' }),
    validActions: z.array(ConfirmationActionSchema).optional().openapi({
      description: 'Returned on prepare validation errors',
    }),
  }),
)

const ImpersonationResponseSchema = registry.register(
  'ImpersonationResponse',
  z.object({
    accessToken: z.string().openapi({ description: 'Short-lived impersonation access token' }),
    expiresAt: z.string().datetime(),
    userId: z.string().openapi({ description: 'Impersonated user id' }),
    role: z.string().openapi({ description: 'Role of the impersonated user', example: 'USER' }),
  }),
)

const AuditLogEntrySchema = registry.register(
  'AuditLogEntry',
  z.object({
    id: z.string(),
    actor_user_id: z.string(),
    organization_id: z.string().nullable().optional(),
    chain_seq: z.union([z.string(), z.number()]).optional(),
    action: z.string(),
    target_type: z.string(),
    target_id: z.string(),
    metadata: z.record(z.string(), z.unknown()),
    created_at: z.string().datetime(),
    prev_hash: z.string().nullable().optional(),
    row_hash: z.string().nullable().optional(),
  }),
)

const AuditLogIntegrityFailureSchema = registry.register(
  'AuditLogIntegrityFailure',
  z.object({
    id: z.string().openapi({ description: 'Audit log row id where the chain broke' }),
    index: z.number().int().openapi({ description: 'Zero-based position of the row in chain order' }),
    reason: z.enum(['missing_hash', 'prev_hash_mismatch', 'row_hash_mismatch', 'fork_detected']),
    expected: z.string().optional().openapi({ description: 'Expected hash value when applicable' }),
    actual: z.string().nullable().optional().openapi({ description: 'Observed hash value when applicable' }),
  }),
)

const AuditLogVerificationResultSchema = registry.register(
  'AuditLogVerificationResult',
  z.object({
    organization_id: z.string().nullable().openapi({
      description: 'Organization chain that was verified, or null for the legacy null-organization chain',
    }),
    verified: z.boolean().openapi({ description: 'True when the whole chain is intact' }),
    checked_count: z.number().int(),
    head_hash: z.string().openapi({ description: 'Row hash of the first row, or the genesis hash when empty' }),
    tail_hash: z.string().openapi({ description: 'Row hash of the last row, or the genesis hash when empty' }),
    failures: z.array(AuditLogIntegrityFailureSchema).openapi({
      description: 'Integrity failures in chain order; the first entry is the first broken row',
    }),
  }),
)

const AuditLogExportSchema = registry.register(
  'AuditLogExport',
  z.object({
    organization_id: z.string(),
    exported_at: z.string().datetime(),
    chain: AuditLogVerificationResultSchema,
    audit_logs: z.array(AuditLogEntrySchema).openapi({
      description: 'Organization-scoped audit rows, redacted with the shared privacy redactor',
    }),
    proof: z.array(
      z.object({
        id: z.string(),
        prev_hash: z.string().nullable(),
        row_hash: z.string().nullable(),
      }),
    ),
  }),
)

const AuditLogVerifyRequestSchema = registry.register(
  'AuditLogVerifyRequest',
  z.object({
    organization_id: z.string().optional().openapi({
      description: 'Organization chain to verify; omit to verify the legacy null-organization chain',
    }),
  }),
)

const ADMIN_SECURITY_SECURITY = [{ bearerAuth: [] }]
const adminSecurityError = (description: string, schema: z.ZodType = AdminSecurityErrorResponseSchema) =>
  jsonResponse(description, schema)

const organizationIdParameter = {
  name: 'organizationId',
  in: 'path' as const,
  required: true,
  schema: { type: 'string' as const },
  description: 'Organization identifier whose audit chain is targeted',
}

// POST /api/admin/confirm/prepare
registry.registerPath({
  method: 'post',
  path: '/api/admin/confirm/prepare',
  operationId: 'adminPrepareConfirmationToken',
  summary: 'Prepare a confirmation token for a destructive admin action',
  description:
    'Step 1 of the two-step dual-control contract. Issues a short-lived, action-scoped, ' +
    'user-bound token. Single-control tokens expire after 5 minutes; dual-control tokens ' +
    'expire after 15 minutes and are not usable until a different admin approves them via ' +
    '`POST /api/admin/confirm/approve/{tokenId}`. Tokens are single-use.',
  tags: ['Admin Security'],
  security: ADMIN_SECURITY_SECURITY,
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: PrepareConfirmationRequestSchema } },
    },
  },
  responses: {
    201: jsonResponse('Confirmation token issued', PrepareConfirmationResponseSchema),
    400: adminSecurityError('Missing or invalid action'),
    401: adminSecurityError('Missing or invalid bearer token', stringError),
    403: adminSecurityError('Admin role required', stringError),
    500: adminSecurityError('Unexpected server error', ErrorEnvelope),
  },
})

// POST /api/admin/confirm/approve/:tokenId
registry.registerPath({
  method: 'post',
  path: '/api/admin/confirm/approve/{tokenId}',
  operationId: 'adminApproveConfirmationToken',
  summary: 'Approve a dual-control confirmation token',
  description:
    'Step 2 of dual-control. A second admin, different from the admin who prepared the ' +
    'token, approves it. Self-approval, double approval, expired or already-used tokens, ' +
    'unknown tokens, and tokens for actions that do not require dual control are rejected.',
  tags: ['Admin Security'],
  security: ADMIN_SECURITY_SECURITY,
  parameters: [
    {
      name: 'tokenId',
      in: 'path',
      required: true,
      schema: { type: 'string', format: 'uuid' },
      description: 'Confirmation token id returned by prepare',
    },
  ],
  responses: {
    200: jsonResponse('Token approved', ApproveConfirmationResponseSchema),
    401: adminSecurityError('Missing or invalid bearer token', stringError),
    403: adminSecurityError('Admin role required', stringError),
    404: adminSecurityError('Token not found'),
    409: adminSecurityError(
      'Self-approval, double approval, expired/used token, or action does not require approval',
    ),
    500: adminSecurityError('Unexpected server error', ErrorEnvelope),
  },
})

// POST /api/admin/impersonate/:userId
registry.registerPath({
  method: 'post',
  path: '/api/admin/impersonate/{userId}',
  operationId: 'adminImpersonateUser',
  summary: 'Issue a short-lived impersonation token for a user',
  description:
    'Requires admin authentication plus step-up verification. Supply the step-up session ' +
    'id in the `X-Step-Up-Session-Id` header (or `stepUpSessionId` in the JSON body). ' +
    'The endpoint mints an impersonation access token, records the session, and writes an ' +
    '`impersonation.start` audit log entry.',
  tags: ['Admin Security'],
  security: ADMIN_SECURITY_SECURITY,
  parameters: [
    {
      name: 'userId',
      in: 'path',
      required: true,
      schema: { type: 'string' },
      description: 'Target user to impersonate',
    },
    {
      name: 'X-Step-Up-Session-Id',
      in: 'header',
      required: false,
      schema: { type: 'string' },
      description: 'Step-up session id from the webauthn step-up flow (required unless supplied as stepUpSessionId in the body)',
    },
  ],
  request: {
    body: {
      required: false,
      content: {
        'application/json': {
          schema: z.object({
            stepUpSessionId: z.string().optional().openapi({
              description: 'Alternative to X-Step-Up-Session-Id header',
            }),
          }),
        },
      },
    },
  },
  responses: {
    200: jsonResponse('Impersonation token issued', ImpersonationResponseSchema),
    401: jsonResponse(
      'Missing/invalid bearer token or step-up verification failed',
      z.union([stepUpError, stringError]),
    ),
    403: adminSecurityError('Admin role required', stringError),
    404: adminSecurityError('Target user not found', stringError),
    500: adminSecurityError('Unexpected server error', ErrorEnvelope),
  },
})

// GET /api/admin/audit-logs/organizations/:organizationId/export
registry.registerPath({
  method: 'get',
  path: '/api/admin/audit-logs/organizations/{organizationId}/export',
  operationId: 'adminExportOrganizationAuditLogs',
  summary: 'Export an organization audit-log chain',
  description:
    'Returns the complete organization-scoped audit trail as a single JSON document ' +
    '(`application/json`): redacted audit rows, a chain-verification summary, and a proof ' +
    'array of `{ id, prev_hash, row_hash }`. The export is not paginated and is not streamed.',
  tags: ['Audit Logs'],
  security: ADMIN_SECURITY_SECURITY,
  parameters: [organizationIdParameter],
  responses: {
    200: {
      description: 'Organization audit-log export',
      content: { 'application/json': { schema: AuditLogExportSchema } },
    },
    401: adminSecurityError('Missing or invalid bearer token', stringError),
    403: adminSecurityError('Admin role required', stringError),
    500: adminSecurityError('Failed to export audit logs', stringError),
  },
})

// GET /api/admin/audit-logs/organizations/:organizationId/verify
registry.registerPath({
  method: 'get',
  path: '/api/admin/audit-logs/organizations/{organizationId}/verify',
  operationId: 'adminVerifyOrganizationAuditLogChain',
  summary: 'Verify an organization audit-log hash chain',
  description:
    'Recomputes row hashes and previous-hash links for the organization chain. Returns 200 ' +
    'with `verified: true` when intact, or 409 with the same result shape and a non-empty ' +
    '`failures` list (first entry = first broken row) when tampered.',
  tags: ['Audit Logs'],
  security: ADMIN_SECURITY_SECURITY,
  parameters: [organizationIdParameter],
  responses: {
    200: jsonResponse('Audit-log chain is valid', AuditLogVerificationResultSchema),
    401: adminSecurityError('Missing or invalid bearer token', stringError),
    403: adminSecurityError('Admin role required', stringError),
    409: jsonResponse('Audit-log chain verification failed', AuditLogVerificationResultSchema),
    500: adminSecurityError('Failed to verify audit log chain', stringError),
  },
})

// POST /api/admin/audit-logs/verify
registry.registerPath({
  method: 'post',
  path: '/api/admin/audit-logs/verify',
  operationId: 'adminVerifyAuditLogChain',
  summary: 'Verify an audit-log hash chain',
  description:
    'Accepts an optional `organization_id` in the JSON body; when omitted it verifies the ' +
    'legacy null-organization chain. Returns 200 with `verified: true` or 409 with the same ' +
    'result shape and the list of integrity failures.',
  tags: ['Audit Logs'],
  security: ADMIN_SECURITY_SECURITY,
  request: {
    body: {
      required: false,
      content: { 'application/json': { schema: AuditLogVerifyRequestSchema } },
    },
  },
  responses: {
    200: jsonResponse('Audit-log chain is valid', AuditLogVerificationResultSchema),
    401: adminSecurityError('Missing or invalid bearer token', stringError),
    403: adminSecurityError('Admin role required', stringError),
    409: jsonResponse('Audit-log chain verification failed', AuditLogVerificationResultSchema),
    500: adminSecurityError('Failed to verify audit log chain', stringError),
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
    payload: z.record(z.string(), z.unknown()).nullable().openapi({ example: { vaultId: 'vault_1' } }),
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

// ==================== ADMIN OPERATIONS ====================

const adminOpsSecurity = [{ bearerAuth: [] }]
const adminOpsErrorSchema = z.object({ error: z.string() })
const adminOpsUnauthorized = jsonResponse('Missing, invalid, or expired bearer token', adminOpsErrorSchema)
const adminOpsForbidden = jsonResponse('Admin role required', adminOpsErrorSchema)
const adminOpsServerError = jsonResponse('Internal server error', adminOpsErrorSchema)

const HorizonCheckpointSchema = registry.register(
  'HorizonCheckpoint',
  z.object({
    contractAddress: z.string().openapi({ example: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4' }),
    lastLedger: z.number().int().nonnegative().openapi({ example: 51234567 }),
    lastPagingToken: z.string().nullable().openapi({ example: '220050643850465280-1' }),
    updatedAt: z.string().datetime(),
    createdAt: z.string().datetime(),
  }),
)

const HorizonListenerStatusResponseSchema = registry.register(
  'HorizonListenerStatusResponse',
  z.object({
    data: z.object({
      cursor: z.object({
        effectiveLedger: z.number().int().nonnegative().nullable(),
        checkpoints: z.array(HorizonCheckpointSchema),
      }),
      lastProcessedLedger: z.number().int().nonnegative().nullable(),
      latestProcessedLedger: z.number().int().nonnegative().nullable(),
      lag: z.number().nullable(),
      heartbeatAgeMs: z.number().int().nonnegative().nullable(),
      lastProcessedAt: z.string().datetime().nullable(),
      listenerStateUpdatedAt: z.string().datetime().nullable(),
      lastError: z
        .object({
          eventId: z.string(),
          message: z.string(),
          retryCount: z.number().int().nonnegative(),
          failedAt: z.string().datetime().nullable(),
        })
        .nullable(),
    }),
  }),
)

const HorizonResetCursorRequestSchema = registry.register(
  'HorizonResetCursorRequest',
  z.object({
    contractAddress: z
      .string()
      .optional()
      .openapi({ description: 'Target Horizon contract address. Required when multiple or no contracts are configured.' }),
    ledger: z.number().int().nonnegative().openapi({ description: 'Non-negative safe integer ledger sequence to reset the cursor to', example: 51234500 }),
    pagingToken: z
      .string()
      .max(256)
      .nullable()
      .optional()
      .openapi({ description: 'Optional non-empty paging token up to 256 characters, or null to clear' }),
    force: z
      .boolean()
      .optional()
      .default(false)
      .openapi({ description: 'Must be true to move the cursor behind already-processed events' }),
    reason: z
      .string()
      .optional()
      .openapi({ description: 'Operator reason recorded in the audit log (sanitized for PII/secrets)' }),
  }),
)

const HorizonResetCursorResponseSchema = registry.register(
  'HorizonResetCursorResponse',
  z.object({
    message: z.string().openapi({ example: 'Horizon listener cursor reset' }),
    checkpoint: HorizonCheckpointSchema.nullable(),
    previousCheckpoint: HorizonCheckpointSchema.nullable(),
    latestProcessedLedger: z.number().int().nonnegative().nullable(),
    forced: z.boolean(),
    auditLogId: z.string(),
  }),
)

const DriftedVaultSchema = registry.register(
  'DriftedVault',
  z.object({
    vaultId: z.string(),
    driftedFields: z.array(z.string()),
    persisted: z.object({
      status: z.string(),
      amount: z.string(),
      verifier: z.string(),
    }),
    onChain: z.object({
      status: z.string(),
      amount: z.string(),
      verifier: z.string(),
    }),
  }),
)

const TransactionEtlDriftReportSchema = registry.register(
  'TransactionEtlDriftReport',
  z.object({
    totalVaults: z.number().int().nonnegative(),
    checked: z.number().int().nonnegative(),
    driftDetected: z.number().int().nonnegative(),
    missingOnChain: z.number().int().nonnegative(),
    errors: z.number().int().nonnegative(),
    driftedVaults: z.array(DriftedVaultSchema),
  }),
)

const VaultAutoRepairResponseSchema = registry.register(
  'VaultAutoRepairResponse',
  z.object({
    success: z.boolean(),
    message: z.string().openapi({ example: 'Vault auto-repaired successfully' }),
    repairedFields: z.array(z.string()).optional(),
  }),
)

const SlowQueryEntrySchema = registry.register(
  'SlowQueryEntry',
  z.object({
    fingerprint: z.string().openapi({ description: 'Normalized SQL fingerprint with literals replaced by placeholders' }),
    durationMs: z.number().nonnegative(),
    capturedAt: z.string().datetime(),
  }),
)

const SlowQueriesResponseSchema = registry.register(
  'SlowQueriesResponse',
  z.object({
    data: z.object({
      count: z.number().int().nonnegative(),
      thresholdMs: z.number().int().nonnegative(),
      bufferSize: z.number().int().positive(),
      entries: z.array(SlowQueryEntrySchema),
    }),
  }),
)

const AbuseCategoryCountsResponseSchema = registry.register(
  'AbuseCategoryCountsResponse',
  z.object({
    data: z.object({
      'brute-force': z.number().int().nonnegative(),
      enumeration: z.number().int().nonnegative(),
      'payload-anomaly': z.number().int().nonnegative(),
      'rate-limit-trip': z.number().int().nonnegative(),
    }),
  }),
)

const EmbeddingVersionCountSchema = registry.register(
  'EmbeddingVersionCount',
  z.object({
    modelVersion: z.string().openapi({ example: 'deterministic-v1' }),
    count: z.number().int().nonnegative(),
    isCurrent: z.boolean(),
  }),
)

const EmbeddingDriftReportSchema = registry.register(
  'EmbeddingDriftReport',
  z.object({
    currentModelVersion: z.string().openapi({ example: 'deterministic-v1' }),
    totalEmbeddings: z.number().int().nonnegative(),
    staleCount: z.number().int().nonnegative(),
    currentCount: z.number().int().nonnegative(),
    versions: z.array(EmbeddingVersionCountSchema),
  }),
)

const EmbeddingReembedRequestSchema = registry.register(
  'EmbeddingReembedRequest',
  z.object({
    reset_cursor: z
      .boolean()
      .optional()
      .default(false)
      .openapi({ description: 'When true, resets the backfill cursor before starting the re-embed run' }),
    max_batches: z
      .number()
      .int()
      .positive()
      .optional()
      .openapi({ description: 'Maximum number of batches to process in this invocation' }),
  }),
)

const EmbeddingReembedResponseSchema = registry.register(
  'EmbeddingReembedResponse',
  z.object({
    batches: z.number().int().nonnegative(),
    processed: z.number().int().nonnegative(),
    reindexed: z.number().int().nonnegative(),
    skippedUpToDate: z.number().int().nonnegative(),
    cursor: z.string().nullable(),
    done: z.boolean(),
    paused: z.boolean().optional(),
  }),
)

const BackfillProgressSnapshotSchema = registry.register(
  'BackfillProgressSnapshot',
  z.object({
    jobName: z.string().openapi({ example: 'milestone-evidence-embedding-reindex' }),
    cursor: z.string().nullable(),
    processed: z.number().int().nonnegative(),
    paused: z.boolean(),
    etaMs: z.number().int().nonnegative().nullable(),
    updatedAt: z.string().datetime(),
  }),
)

const BackfillListResponseSchema = registry.register(
  'BackfillListResponse',
  z.object({
    data: z.array(BackfillProgressSnapshotSchema),
  }),
)

const BackfillStateChangeResponseSchema = registry.register(
  'BackfillStateChangeResponse',
  z.object({
    paused: z.boolean(),
    jobName: z.string(),
  }),
)

// GET /api/admin/horizon/listener
registry.registerPath({
  method: 'get',
  path: '/api/admin/horizon/listener',
  operationId: 'adminGetHorizonListenerStatus',
  summary: 'Get Horizon listener status (admin only)',
  description:
    'Admin-only. Returns Horizon listener checkpoints, effective cursor ledger, latest processed ledger, lag, heartbeat age, and most recent failed event.',
  tags: ['Admin Operations'],
  security: adminOpsSecurity,
  responses: {
    200: jsonResponse('Horizon listener status', HorizonListenerStatusResponseSchema),
    401: adminOpsUnauthorized,
    403: adminOpsForbidden,
    500: adminOpsServerError,
  },
})

// POST /api/admin/horizon/listener/reset-cursor
registry.registerPath({
  method: 'post',
  path: '/api/admin/horizon/listener/reset-cursor',
  operationId: 'adminResetHorizonListenerCursor',
  summary: 'Reset Horizon listener cursor (admin only, confirmation token required)',
  description:
    'Admin-only destructive operation protected by a confirmation token (`horizon.cursor.reset` via `X-Confirmation-Token`). ' +
    'Resets the resumable checkpoint cursor for a Horizon contract and writes an audit log entry (`horizon.listener.cursor_reset`).',
  tags: ['Admin Operations'],
  security: adminOpsSecurity,
  parameters: [
    {
      name: 'X-Confirmation-Token',
      in: 'header',
      required: true,
      schema: { type: 'string' },
      description: 'Short-lived confirmation token prepared for action `horizon.cursor.reset`.',
    },
  ],
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: HorizonResetCursorRequestSchema,
        },
      },
    },
  },
  responses: {
    200: jsonResponse('Horizon listener cursor reset', HorizonResetCursorResponseSchema),
    400: jsonResponse('Invalid ledger, pagingToken, force flag, or missing contractAddress', adminOpsErrorSchema),
    401: adminOpsUnauthorized,
    403: adminOpsForbidden,
    409: jsonResponse(
      'Refusing to move cursor behind already-processed events without force=true',
      z.object({
        error: z.string(),
        latestProcessedLedger: z.number().int().nonnegative(),
        requestedLedger: z.number().int().nonnegative(),
      }),
    ),
    500: adminOpsServerError,
  },
})

// GET /api/admin/transaction-etl/drift-report
registry.registerPath({
  method: 'get',
  path: '/api/admin/transaction-etl/drift-report',
  operationId: 'adminGetTransactionEtlDriftReport',
  summary: 'Generate transaction ETL vault drift report (admin only)',
  description:
    'Admin-only. Reconciles persisted vaults against on-chain Soroban state in batches and reports any drifted or missing vaults.',
  tags: ['Admin Operations'],
  security: adminOpsSecurity,
  parameters: [
    {
      name: 'batchSize',
      in: 'query',
      required: false,
      schema: { type: 'integer', minimum: 1, default: 50 },
      description: 'Number of vaults to reconcile per batch (defaults to 50).',
    },
  ],
  responses: {
    200: jsonResponse('Vault state drift report', TransactionEtlDriftReportSchema),
    401: adminOpsUnauthorized,
    403: adminOpsForbidden,
    500: adminOpsServerError,
  },
})

// POST /api/admin/vaults/:id/auto-repair
registry.registerPath({
  method: 'post',
  path: '/api/admin/vaults/{id}/auto-repair',
  operationId: 'adminAutoRepairVault',
  summary: 'Auto-repair a drifted vault from on-chain state (admin only, step-up required)',
  description:
    'Admin-only destructive operation protected by step-up authentication (`X-Step-Up-Session-Id`). ' +
    'Reconciles a single vault against on-chain Soroban state, updates drifted persisted fields, and writes an audit log entry (`admin.vault.auto_repair`) when fields are repaired. ' +
    'Accepts no request body.',
  tags: ['Admin Operations'],
  security: adminOpsSecurity,
  parameters: [
    {
      name: 'id',
      in: 'path',
      required: true,
      schema: { type: 'string' },
      description: 'Vault ID to auto-repair.',
    },
    {
      name: 'X-Step-Up-Session-Id',
      in: 'header',
      required: false,
      schema: { type: 'string' },
      description: 'Step-up session ID from POST /api/auth/webauthn/assert (may also be supplied as `stepUpSessionId` in the JSON body).',
    },
  ],
  request: {
    body: {
      required: false,
      content: {
        'application/json': {
          schema: z
            .object({
              stepUpSessionId: z
                .string()
                .optional()
                .openapi({ description: 'Optional step-up session ID if not provided in X-Step-Up-Session-Id header' }),
            })
            .openapi('VaultAutoRepairRequest'),
        },
      },
    },
  },
  responses: {
    200: jsonResponse('Vault auto-repaired or no drift detected', VaultAutoRepairResponseSchema),
    400: jsonResponse('Soroban not configured, vault not found, or vault missing on-chain', adminOpsErrorSchema),
    401: adminOpsUnauthorized,
    403: adminOpsForbidden,
    409: jsonResponse('Cannot auto-repair a vault in manual admin dispute/hold state', adminOpsErrorSchema),
    500: adminOpsServerError,
  },
})

// GET /api/admin/db/slow-queries
registry.registerPath({
  method: 'get',
  path: '/api/admin/db/slow-queries',
  operationId: 'adminGetDbSlowQueries',
  summary: 'Get buffered slow SQL query samples (admin only)',
  description:
    'Admin-only. Returns the ring-buffered slow-query samples ordered oldest to newest. Contains normalized SQL fingerprints only, with no raw parameters.',
  tags: ['Admin Operations'],
  security: adminOpsSecurity,
  responses: {
    200: jsonResponse('Buffered slow-query samples', SlowQueriesResponseSchema),
    401: adminOpsUnauthorized,
    403: adminOpsForbidden,
  },
})

// GET /api/admin/abuse/category-counts
registry.registerPath({
  method: 'get',
  path: '/api/admin/abuse/category-counts',
  operationId: 'adminGetAbuseCategoryCounts',
  summary: 'Get per-category abuse event counts (admin only)',
  description:
    'Admin-only. Returns in-memory abuse event counts keyed by category (`brute-force`, `enumeration`, `payload-anomaly`, `rate-limit-trip`).',
  tags: ['Admin Operations'],
  security: adminOpsSecurity,
  responses: {
    200: jsonResponse('Per-category abuse counts', AbuseCategoryCountsResponseSchema),
    401: adminOpsUnauthorized,
    403: adminOpsForbidden,
  },
})

// GET /api/admin/embeddings/drift
registry.registerPath({
  method: 'get',
  path: '/api/admin/embeddings/drift',
  operationId: 'adminGetEmbeddingDrift',
  summary: 'Get embedding model version drift report (admin only)',
  description:
    'Admin-only. Returns a breakdown of stored milestone embeddings grouped by `model_version` versus the active model version, and writes an audit log entry (`admin.embeddings.drift.read`).',
  tags: ['Admin Operations'],
  security: adminOpsSecurity,
  responses: {
    200: jsonResponse('Embedding drift report', EmbeddingDriftReportSchema),
    401: adminOpsUnauthorized,
    403: adminOpsForbidden,
    500: adminOpsServerError,
  },
})

// POST /api/admin/embeddings/reembed
registry.registerPath({
  method: 'post',
  path: '/api/admin/embeddings/reembed',
  operationId: 'adminTriggerEmbeddingReembed',
  summary: 'Trigger incremental milestone embedding re-embed (admin only, confirmation token required)',
  description:
    'Admin-only destructive operation protected by a confirmation token (`embeddings.force_resync` via `X-Confirmation-Token`). ' +
    'Runs resumable re-embed batches for stale milestone embeddings and writes an audit log entry (`admin.embeddings.reembed.triggered`).',
  tags: ['Admin Operations'],
  security: adminOpsSecurity,
  parameters: [
    {
      name: 'X-Confirmation-Token',
      in: 'header',
      required: true,
      schema: { type: 'string' },
      description: 'Short-lived confirmation token prepared for action `embeddings.force_resync`.',
    },
  ],
  request: {
    body: {
      required: false,
      content: {
        'application/json': {
          schema: EmbeddingReembedRequestSchema,
        },
      },
    },
  },
  responses: {
    202: jsonResponse('Re-embed batches executed', EmbeddingReembedResponseSchema),
    401: adminOpsUnauthorized,
    403: adminOpsForbidden,
    500: adminOpsServerError,
  },
})

// GET /api/admin/backfills
registry.registerPath({
  method: 'get',
  path: '/api/admin/backfills',
  operationId: 'adminListBackfills',
  summary: 'List backfill jobs and progress (admin only)',
  description:
    'Admin-only. Lists all known backfill jobs with their persisted cursor, processed count, paused state, and estimated time remaining.',
  tags: ['Admin Operations'],
  security: adminOpsSecurity,
  responses: {
    200: jsonResponse('Backfill job progress list', BackfillListResponseSchema),
    401: adminOpsUnauthorized,
    403: adminOpsForbidden,
    500: adminOpsServerError,
  },
})

// POST /api/admin/backfills/:name/pause
registry.registerPath({
  method: 'post',
  path: '/api/admin/backfills/{name}/pause',
  operationId: 'adminPauseBackfill',
  summary: 'Pause a backfill job (admin only)',
  description:
    'Admin-only destructive/operational action. Pauses a running backfill job while preserving its cursor and writes an audit log entry (`backfill.pause`). ' +
    'Takes no request body.',
  tags: ['Admin Operations'],
  security: adminOpsSecurity,
  parameters: [
    {
      name: 'name',
      in: 'path',
      required: true,
      schema: { type: 'string' },
      description: 'Backfill job name (e.g. `milestone-evidence-embedding-reindex`).',
    },
  ],
  request: {
    body: {
      required: false,
      content: {
        'application/json': {
          schema: z.object({}).openapi('BackfillPauseRequest'),
        },
      },
    },
  },
  responses: {
    200: jsonResponse('Backfill job paused', BackfillStateChangeResponseSchema),
    401: adminOpsUnauthorized,
    403: adminOpsForbidden,
    500: adminOpsServerError,
  },
})

// POST /api/admin/backfills/:name/resume
registry.registerPath({
  method: 'post',
  path: '/api/admin/backfills/{name}/resume',
  operationId: 'adminResumeBackfill',
  summary: 'Resume a paused backfill job (admin only)',
  description:
    'Admin-only destructive/operational action. Resumes a paused backfill job from its saved cursor and writes an audit log entry (`backfill.resume`). ' +
    'Takes no request body.',
  tags: ['Admin Operations'],
  security: adminOpsSecurity,
  parameters: [
    {
      name: 'name',
      in: 'path',
      required: true,
      schema: { type: 'string' },
      description: 'Backfill job name (e.g. `milestone-evidence-embedding-reindex`).',
    },
  ],
  request: {
    body: {
      required: false,
      content: {
        'application/json': {
          schema: z.object({}).openapi('BackfillResumeRequest'),
        },
      },
    },
  },
  responses: {
    200: jsonResponse('Backfill job resumed', BackfillStateChangeResponseSchema),
    401: adminOpsUnauthorized,
    403: adminOpsForbidden,
    500: adminOpsServerError,
  },
})

// ==================== NOTIFICATIONS & NOTIFICATION PREFERENCES ====================
// Routes from src/routes/notifications.ts and src/routes/notificationPreferences.ts.
// Neither router validates with zod, so these schemas mirror the inline checks and
// reuse the same validators and key types.

export const NotificationSchema = registry.register(
  'Notification',
  z.object({
    id: z.string().uuid(),
    user_id: z.string().openapi({ example: 'user_123' }),
    type: z.string().openapi({ example: 'vault_failure' }),
    title: z.string(),
    message: z.string(),
    data: z.record(z.string(), z.unknown()).nullable(),
    idempotency_key: z.string().nullable(),
    read_at: z.string().datetime().nullable(),
    archived_at: z.string().datetime().nullable(),
    created_at: z.string().datetime(),
  }),
)

export const NotificationListResponseSchema = registry.register(
  'NotificationListResponse',
  z.object({
    data: z.array(NotificationSchema),
    pagination: z.object({
      ...PaginationCursor.shape,
      cursor: z.string().nullable().optional().openapi({
        description: 'Cursor supplied with this request, or null for the first page.',
      }),
    }),
  }),
)

const storedQuietHoursTime = z.string().openapi({
  description: 'Local time. Defaults use HH:MM; stored values may include seconds (HH:MM:SS).',
  example: '22:00',
})
const preferenceTimestamp = z.string().openapi({
  description: 'Timestamp string; not guaranteed to be ISO 8601.',
})

export const UserNotificationPreferencesSchema = registry.register(
  'UserNotificationPreferences',
  z.object({
    id: z.string().nullable().openapi({
      description: 'Null when nothing is stored for the user and defaults are returned.',
    }),
    user_id: z.string().openapi({ example: 'user_123' }),
    timezone: z.string().openapi({ description: 'IANA timezone identifier', example: 'UTC' }),
    quiet_hours_enabled: z.boolean(),
    quiet_hours_start: storedQuietHoursTime,
    quiet_hours_end: storedQuietHoursTime,
    created_at: preferenceTimestamp,
    updated_at: preferenceTimestamp,
  }),
)

const quietHoursTimeInput = z.string().refine(isValidTimeFormat).optional().openapi({
  description: '24-hour local time in HH:MM format',
  pattern: '^([0-1]?[0-9]|2[0-3]):([0-5][0-9])$',
  example: '22:00',
})

export const UpdateUserNotificationPreferencesSchema = registry.register(
  'UpdateUserNotificationPreferences',
  z.object({
    timezone: z.string().refine(isValidTimezone).optional().openapi({
      description: 'IANA timezone identifier',
      example: 'America/New_York',
    }),
    quiet_hours_enabled: z.boolean().optional(),
    quiet_hours_start: quietHoursTimeInput,
    quiet_hours_end: quietHoursTimeInput,
  }),
)

// Typed against the model's key unions so a new category or channel fails type-checking
// here. The import is type-only because the model module opens the database.
const orgPreferenceCategories: Record<NotificationCategory, z.ZodOptional<z.ZodBoolean>> = {
  vault_failure: z.boolean().optional(),
  milestone_reminder: z.boolean().optional(),
  milestone_reminder_deferred: z.boolean().optional(),
  milestone_reminder_processed: z.boolean().optional(),
  milestone_digest: z.boolean().optional(),
  saved_search_match: z.boolean().optional(),
}
const orgPreferenceChannels: Record<NotificationChannel, z.ZodOptional<z.ZodBoolean>> = {
  email: z.boolean().optional(),
}

export const OrgNotificationPreferencesSchema = registry.register(
  'OrgNotificationPreferences',
  z.object({
    organizationId: z.string().openapi({ example: 'org_123' }),
    categories: z.object(orgPreferenceCategories),
    channels: z.object(orgPreferenceChannels),
  }),
)

export const UpdateOrgNotificationPreferencesSchema = registry.register(
  'UpdateOrgNotificationPreferences',
  z.object({
    categories: z.strictObject(orgPreferenceCategories).optional(),
    channels: z.strictObject(orgPreferenceChannels).optional(),
  }),
)

// `authenticate` and `queryParser` respond with a string error; everything else goes
// through the central error handler and uses ErrorEnvelope.
const notificationMixedError = (description: string) =>
  jsonResponse(description, z.union([ErrorEnvelope, stringError]))
const notificationUnauthorized = notificationMixedError('Missing, invalid, or expired bearer token')

const notificationOperations = {
  tags: ['Notifications'],
  security: [{ bearerAuth: [] }],
  servers: [{ url: '/' }],
}
const notificationPreferenceOperations = {
  ...notificationOperations,
  tags: ['Notifications', 'Notification Preferences'],
}

// Same legacy + /api/v1 pair that mountVersionedRoute mounts.
const registerNotificationPath = registerApiKeyPath

registerNotificationPath({
  ...notificationOperations,
  method: 'get',
  path: '/api/notifications',
  operationId: 'listNotifications',
  summary: 'List the authenticated user’s notifications',
  description:
    'Returns non-archived notifications, newest first, using cursor pagination. The `status` and ' +
    '`includeArchived` filters are currently rejected with 400 by the query parser.',
  request: {
    query: z.object({
      cursor: z.string().optional().openapi({ description: '`next_cursor` from the previous page' }),
      limit: z.number().int().min(1).max(100).default(20).openapi({
        description: 'Page size. Values above 100 are clamped to 100.',
      }),
    }),
  },
  responses: {
    200: jsonResponse('Page of notifications', NotificationListResponseSchema),
    400: notificationMixedError('Invalid cursor or query parameters'),
    401: notificationUnauthorized,
  },
})

registerNotificationPath({
  ...notificationOperations,
  method: 'patch',
  path: '/api/notifications/{id}/read',
  operationId: 'markNotificationRead',
  summary: 'Mark a notification as read',
  request: { params: z.object({ id: z.string().uuid() }) },
  responses: {
    200: jsonResponse('Updated notification', NotificationSchema),
    401: notificationUnauthorized,
    404: jsonResponse('Notification not found or not owned by the caller', ErrorEnvelope),
  },
})

registerNotificationPath({
  ...notificationOperations,
  method: 'post',
  path: '/api/notifications/read-all',
  operationId: 'markAllNotificationsRead',
  summary: 'Mark all of the authenticated user’s notifications as read',
  responses: {
    200: jsonResponse('Number of notifications updated', z.object({ updated: z.number().int() })),
    401: notificationUnauthorized,
  },
})

registerNotificationPath({
  ...notificationPreferenceOperations,
  method: 'get',
  path: '/api/users/me/notification-preferences',
  operationId: 'getUserNotificationPreferences',
  summary: 'Get the authenticated user’s notification preferences',
  description: 'Returns default preferences when none are stored.',
  responses: {
    200: jsonResponse('Notification preferences', UserNotificationPreferencesSchema),
    401: notificationUnauthorized,
  },
})

registerNotificationPath({
  ...notificationPreferenceOperations,
  method: 'put',
  path: '/api/users/me/notification-preferences',
  operationId: 'updateUserNotificationPreferences',
  summary: 'Update the authenticated user’s notification preferences',
  description: 'Creates or updates preferences. Omitted fields keep their current or default value.',
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: UpdateUserNotificationPreferencesSchema } },
    },
  },
  responses: {
    200: jsonResponse('Updated notification preferences', UserNotificationPreferencesSchema),
    400: jsonResponse('Invalid timezone, flag, or quiet-hours time', ErrorEnvelope),
    401: notificationUnauthorized,
  },
})

registerNotificationPath({
  ...notificationPreferenceOperations,
  method: 'delete',
  path: '/api/users/me/notification-preferences',
  operationId: 'resetUserNotificationPreferences',
  summary: 'Reset the authenticated user’s notification preferences',
  description: 'Deletes stored preferences and returns the defaults.',
  responses: {
    200: jsonResponse('Default notification preferences', UserNotificationPreferencesSchema),
    401: notificationUnauthorized,
  },
})

const ORG_PREFERENCES_MOUNT_NOTE =
  'Note: the router is currently mounted only under `/api/users/me/notification-preferences`, so this ' +
  'operation is not yet reachable at the documented organization path.'

registerNotificationPath({
  ...notificationPreferenceOperations,
  method: 'get',
  path: '/api/orgs/{orgId}/notification-preferences',
  operationId: 'getOrgNotificationPreferences',
  summary: 'Get an organization’s notification preferences',
  description: `Available to any organization member. ${ORG_PREFERENCES_MOUNT_NOTE}`,
  parameters: [ORG_ID_PARAM],
  responses: {
    200: jsonResponse('Resolved organization preferences', OrgNotificationPreferencesSchema),
    401: notificationUnauthorized,
    403: jsonResponse('Not a member of this organization', ErrorEnvelope),
    404: jsonResponse('Organization not found', ErrorEnvelope),
  },
})

registerNotificationPath({
  ...notificationPreferenceOperations,
  method: 'put',
  path: '/api/orgs/{orgId}/notification-preferences',
  operationId: 'updateOrgNotificationPreferences',
  summary: 'Update an organization’s notification preferences',
  description: `Requires the owner or admin role. ${ORG_PREFERENCES_MOUNT_NOTE}`,
  parameters: [ORG_ID_PARAM],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: UpdateOrgNotificationPreferencesSchema } },
    },
  },
  responses: {
    200: jsonResponse('Updated organization preferences', OrgNotificationPreferencesSchema),
    400: jsonResponse('Invalid body, or unknown category or channel', ErrorEnvelope),
    401: notificationUnauthorized,
    403: jsonResponse('Requires the organization owner or admin role', ErrorEnvelope),
    404: jsonResponse('Organization not found', ErrorEnvelope),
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
