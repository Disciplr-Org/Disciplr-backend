import { Router, Request, Response, NextFunction } from 'express'
import type { Prisma } from '@prisma/client'
import { z } from 'zod'
import { AuthService } from '../services/auth.service.js'
import {
  registerSchema,
  loginSchema,
  refreshSchema,
  changePasswordSchema,
  logoutSchema,
  webauthnAssertSchema,
  userRoleUpdateSchema,
} from '../lib/validation.js'

export { refreshSchema, changePasswordSchema, logoutSchema, webauthnAssertSchema, userRoleUpdateSchema }
import { createAuditLog } from '../lib/audit-logs.js'
import { authenticate } from '../middleware/auth.js'
import { revokeSession, revokeAllUserSessions } from '../services/session.js'
import { requireStepUp } from '../middleware/stepUp.js'
import { requireJson } from '../middleware/requireJson.js'
import { AUTH_JSON_MAX_BYTES } from '../middleware/requestBodyLimits.js'
import { AppError } from '../middleware/errorHandler.js'
import { prisma } from '../lib/prisma.js'
import { UserRole } from '../types/user.js'
import { requestTelemetry } from '../middleware/telemetry.js'
import { authRateLimiter, accountLoginLimiter } from '../middleware/rateLimiter.js'
import { getEnv } from '../config/env.js'
import { generateAccessToken } from '../lib/auth-utils.js'
import { recordSession } from '../services/session.js'
import { randomUUID } from 'node:crypto'

export const authRouter = Router();
authRouter.use(requestTelemetry);

const authJson = requireJson({ maxBytes: AUTH_JSON_MAX_BYTES });

const userIdOnlyLoginSchema = z.object({
  userId: z.string().uuid('userId must be a valid UUID'),
})

const userIdParamSchema = z.object({
  id: z.string().uuid('id must be a valid UUID'),
})

const credentialIdSchema = z
  .string()
  .min(16, 'credentialId is too short.')
  .max(1024, 'credentialId is too long.')
  .regex(/^[A-Za-z0-9_-]+$/, 'credentialId contains invalid characters.')

const webauthnRegisterSchema = z.object({
  nonce: z.string().min(1, 'nonce is required.').max(256, 'nonce is too long.'),
  credentialId: credentialIdSchema.optional(),
  clientDataJSON: z.string().min(1, 'clientDataJSON is required.').max(16384, 'clientDataJSON is too long.'),
  attestationObject: z.string().min(1, 'attestationObject is required.').max(32768, 'attestationObject is too long.'),
})

/**
 * The userId-only login path is a development/testing helper that impersonates
 * a user by id without credentials. It must be explicitly enabled via
 * ENABLE_MOCK_LOGIN=true and is forbidden in production (the env validation
 * will fail startup if both NODE_ENV=production and ENABLE_MOCK_LOGIN=true).
 */
const isMockLoginAllowed = (): boolean => {
  if (process.env.NODE_ENV === 'production') return false
  const raw = process.env.ENABLE_MOCK_LOGIN
  if (raw !== undefined) {
    return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase())
  }
  try {
    const env = getEnv()
    return env.ENABLE_MOCK_LOGIN === true
  } catch {
    return false
  }
}

// Mock-login tokens are real, short-lived access tokens. Keep the recorded
// session lifetime in sync with the access-token TTL (15 minutes by default).
const MOCK_LOGIN_TOKEN_TTL_MS = 15 * 60 * 1000

const authUserSelect = {
  id: true,
  role: true,
  lastLoginAt: true,
} as const

const formatAuthUser = (user: { id: string; role: string; lastLoginAt: Date | null }) =>
 ({
  id: user.id,
  role: user.role as UserRole,
  lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
})

const PRISMA_RECORD_NOT_FOUND = 'P2025'

const isRecordNotFound = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as { code?: unknown }).code === PRISMA_RECORD_NOT_FOUND

// ------------- Endpoints -------------

authRouter.post('/register', authJson, authRateLimiter, async (req, res, next) => {
    const result = registerSchema.safeParse(req.body)
    if (!result.success) {
        return next(AppError.validation('Validation failed', result.error.format()))
    }

    try {
        const user = await AuthService.register(result.data)
        res.status(201).json(user)
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Registration failed'
        return next(AppError.badRequest(message))
    }
})

authRouter.post('/login', authJson, authRateLimiter, accountLoginLimiter, async (req, res, next) => {
    if (req.body.userId && !req.body.email && !req.body.password) {
        if (!isMockLoginAllowed()) {
            return next(AppError.forbidden('Mock login is disabled'))
        }

        const result = userIdOnlyLoginSchema.safeParse(req.body)
        if (!result.success) {
            return next(AppError.validation('Validation failed', result.error.format()))
        }

        let updatedUser
        try {
          updatedUser = await prisma.user.update({
            where: { id: result.data.userId },
            data: { lastLoginAt: new Date() },
            select: authUserSelect,
          })
        } catch (error: unknown) {
          if (isRecordNotFound(error)) {
            return next(AppError.notFound('User not found'))
          }
          throw error
        }

        // Issue a real JWT so the token works with `authenticate`-protected
        // routes such as GET /api/vaults. This mirrors the credential login
        // path: a jti is embedded and the matching session row is recorded,
        // so the token is revocable via POST /api/auth/logout.
        const jti = randomUUID()
        const accessToken = generateAccessToken({
          userId: updatedUser.id,
          role: updatedUser.role,
          jti,
        })
        await recordSession(updatedUser.id, jti, new Date(Date.now() + MOCK_LOGIN_TOKEN_TTL_MS))

        const auditLog = await createAuditLog({
          actor_user_id: updatedUser.id,
          action: "auth.mock_login_used",
          target_type: "user",
          target_id: updatedUser.id,
          metadata: {
            userAgent: req.header("user-agent") ?? "unknown",
            ip: req.ip,
          },
        });

        res.status(200).json({
          user: formatAuthUser(updatedUser),
          token: accessToken,
          auditLogId: auditLog.id,
        });
        return;
    }

    const result = loginSchema.safeParse(req.body)
    if (!result.success) {
        return next(AppError.validation('Validation failed', result.error.format()))
    }

    try {
        const data = await AuthService.login(result.data)
        res.json(data)
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Invalid credentials'
        // Mark the response for the account limiter: a failed login should NOT
        // skip the account rate limit (only successful logins are skipped via
        // skipSuccessfulRequests: true in the limiter config)
        return next(AppError.unauthorized(message))
    }
})

authRouter.post('/refresh', authJson, authRateLimiter, async (req, res, next) => {
    const result = refreshSchema.safeParse(req.body)
    if (!result.success) {
        return next(AppError.validation('Validation failed', result.error.format()))
    }

    try {
        const data = await AuthService.refresh(result.data.refreshToken)
        res.json(data)
    } catch (error) {
        if (error instanceof AppError) {
            return next(error)
        }
        return next(AppError.unauthorized(error instanceof Error ? error.message : 'Invalid refresh token'))
    }
})

authRouter.post(
  "/logout",
  authJson,
  authenticate,
  async (req: Request, res: Response, next: NextFunction) => {
    const result = logoutSchema.safeParse(req.body)
    if (!result.success) {
      return next(AppError.validation('Validation failed', result.error.format()))
    }

    const { refreshToken } = result.data;
    if (refreshToken) {
      try {
        await AuthService.logout(refreshToken);
      } catch (error) {
        console.error("Failed to logout refresh token:", error);
      }
    }

    const jti = req.user?.jti;
    if (jti) {
      await revokeSession(jti);
    }

    res.json({ message: "Successfully logged out" });
  },
);

authRouter.post('/logout-all', authenticate, async (req: Request, res: Response, next: NextFunction) => {
  const userId = req.user?.userId
  if (!userId) {
    return next(AppError.unauthorized('Unauthorized'))
  }

  await revokeAllUserSessions(userId);
  res.json({ message: "Successfully logged out from all devices" });
});

authRouter.post(
  '/change-password',
  authJson,
  authenticate,
  authRateLimiter,
  accountLoginLimiter,
  async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.user?.userId
    if (!userId) {
      return next(AppError.unauthorized('Unauthorized'))
    }

    const result = changePasswordSchema.safeParse(req.body)
    if (!result.success) {
      return next(AppError.validation('Validation failed', result.error.format()))
    }

    try {
      const user = await AuthService.changePassword(
        userId,
        result.data.currentPassword,
        result.data.newPassword,
        { keepJti: req.user?.jti },
      )
      res.status(200).json({ message: 'Password changed successfully', user })
    } catch (error) {
      if (error instanceof AppError) {
        return next(error)
      }
      const message = error instanceof Error ? error.message : 'Password change failed'
      return next(AppError.badRequest(message))
    }
  },
);

authRouter.post('/webauthn/challenge', authenticate, async (req, res, next) => {
  if (!req.user?.userId) {
    return next(AppError.unauthorized('Unauthorized'))
  }

  const challenge = await AuthService.issueStepUpChallenge(req.user.userId)
  res.status(200).json(challenge)
})

authRouter.post('/webauthn/register/challenge', authenticate, async (req, res, next) => {
  if (!req.user?.userId) {
    return next(AppError.unauthorized('Unauthorized'))
  }

  const challenge = await AuthService.issueWebAuthnRegistrationChallenge(req.user.userId)
  res.status(200).json(challenge)
})

authRouter.post('/webauthn/register', authJson, authenticate, async (req, res, next) => {
  if (!req.user?.userId) {
    return next(AppError.unauthorized('Unauthorized'))
  }

  const bodyResult = webauthnRegisterSchema.safeParse(req.body)
  if (!bodyResult.success) {
    return next(AppError.validation('Validation failed', bodyResult.error.format()))
  }

  const validated = bodyResult.data
  const result = await AuthService.verifyWebAuthnRegistration({
    nonce: validated.nonce,
    userId: req.user.userId,
    ...(validated.credentialId ? { credentialId: validated.credentialId } : {}),
    clientDataJSON: validated.clientDataJSON,
    attestationObject: validated.attestationObject,
  })

  if (!result.registered || !result.credentialId) {
    return next(AppError.badRequest('Invalid WebAuthn registration'))
  }

  res.status(201).json({ success: true, credentialId: result.credentialId })
})

authRouter.post('/webauthn/assert', authJson, authenticate, async (req, res, next) => {
  const { nonce, credentialId, clientDataJSON, authenticatorData, signature } = req.body as {
    nonce?: string
    credentialId?: string
    clientDataJSON?: string
    authenticatorData?: string
    signature?: string
  }
  if (!req.user?.userId || !nonce || !credentialId || !clientDataJSON || !authenticatorData || !signature) {
    return next(AppError.badRequest('Missing WebAuthn assertion data'))
  }

  // Strict boundary validation: nonce must be a UUID, assertion material must
  // be bounded and well-formed so oversized or malformed assertions are
  // rejected before they reach verification.
  const bodyResult = webauthnAssertSchema.safeParse(req.body)
  if (!bodyResult.success) {
    return next(AppError.validation('Validation failed', bodyResult.error.format()))
  }

  const validated = bodyResult.data

  // Assertions never register credentials: the credential must already exist
  // and the signature is verified against its stored public key.
  const result = await AuthService.verifyStepUpAssertion({
    nonce: validated.nonce,
    userId: req.user.userId,
    credentialId: validated.credentialId,
    clientDataJSON: validated.clientDataJSON,
    authenticatorData: validated.authenticatorData,
    signature: validated.signature,
  })

  if (!result.stepUpSessionId) {
    return next(AppError.unauthorized('Invalid or expired step-up assertion'))
  }

  res.status(200).json({ success: true, stepUpSessionId: result.stepUpSessionId })
})

authRouter.post('/users/:id/role', requireJson, authenticate, requireStepUp(), async (req, res, next) => {
  if (!req.user) {
    return next(AppError.unauthorized('Unauthorized'))
  }
  if (req.user.role !== UserRole.ADMIN) {
    return next(AppError.forbidden('Forbidden: Only admin users can change roles'))
  }

  const paramsResult = userIdParamSchema.safeParse(req.params)
  if (!paramsResult.success) {
    return next(AppError.validation('Validation failed', paramsResult.error.format()))
  }

  if (req.user.userId === paramsResult.data.id) {
    return next(AppError.badRequest('Cannot change your own role'))
  }

  const bodyResult = userRoleUpdateSchema.safeParse(req.body)
  if (!bodyResult.success) {
    return next(AppError.validation('Validation failed', bodyResult.error.format()))
  }

  const targetUserId = paramsResult.data.id
  const nextRole = bodyResult.data.role

  const outcome = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const existing = await tx.user.findUnique({
      where: { id: targetUserId },
      select: authUserSelect,
    })
    if (!existing) {
      return { kind: 'not_found' as const }
    }

    if (existing.role === nextRole) {
      return { kind: 'noop' as const, user: existing }
    }

    const updateResult = await tx.user.updateMany({
      where: { id: targetUserId, role: existing.role },
      data: { role: nextRole },
    })
    if (updateResult.count === 0) {
      return { kind: 'conflict' as const }
    }

    const updated = await tx.user.findUnique({
      where: { id: targetUserId },
      select: authUserSelect,
    })
    if (!updated) {
      return { kind: 'not_found' as const }
    }

    return { kind: 'updated' as const, previousRole: existing.role, user: updated }
  })

  if (outcome.kind === 'not_found') {
    return next(AppError.notFound('User not found'))
  }

  if (outcome.kind === 'conflict') {
    return next(
      AppError.badRequest(
        'Role was modified concurrently; please re-read the current role and retry',
      ),
    )
  }

  if (outcome.kind === 'noop') {
    res.status(200).json({
      user: formatAuthUser(outcome.user),
      auditLogId: null,
      idempotent: true,
    })
    return
  }

  const auditLog = await createAuditLog({
    actor_user_id: req.user.userId,
    action: "auth.role_changed",
    target_type: "user",
    target_id: targetUserId,
    metadata: {
      previousRole: outcome.previousRole,
      newRole: outcome.user.role,
    },
  });

  res.status(200).json({
    user: formatAuthUser(outcome.user),
    auditLogId: auditLog.id,
  });
});