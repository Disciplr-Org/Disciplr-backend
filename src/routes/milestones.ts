import { Router, Request, Response, NextFunction } from 'express'
import { authenticate } from '../middleware/auth.js'

import { requireUser, requireVerifier } from '../middleware/rbac.js'
import { UserRole } from '../types/user.js'
import {
  parseMilestoneInput,
  flattenZodErrors,
} from '../services/vaultValidation.js'

import {
  createMilestoneWithThreshold,
  getMilestonesByVaultId,
  getMilestoneById,
  verifyMilestone,
  validateMilestone,
  validateMilestoneMultiVerifier,
  addMilestoneEvent,
  allMilestonesVerified,
  allMilestonesMetThreshold,
} from '../services/milestones.js'

import { transitionVaultStatus } from '../services/vaultTransitions.js'
import { getVaultById } from '../services/vaultStore.js'
import { requireVaultReadAccess } from '../services/vaultAccess.js'
import { AppError } from '../middleware/errorHandler.js'
import db from '../db/index.js'
import { getPgPool } from '../db/pool.js'
import { MilestoneRepositoryEnhanced } from '../repositories/milestoneRepositoryEnhanced.js'
import {
  recordMilestoneApproval,
  hasVerifierVoted,
  getMilestoneApprovalProgress,
  getMilestoneApprovals,
  DuplicateVerifierVoteError,
  getVerifierProfile,
} from '../services/verifiers.js'
import { VerifierAuthorizationError } from '../services/verifierTransitions.js'

const milestoneRepo = new MilestoneRepositoryEnhanced(db)

import {
  validateIdempotencyKey,
  scopeIdempotencyKey,
  hashRequestPayload,
  getIdempotentResponse,
  saveIdempotentResponse,
  failPendingIdempotentResponse,
  IdempotencyConflictError,
  IdempotencyOwnerMismatchError,
  type OwnerContext,
} from '../services/idempotency.js'

// ┌─── Boundary validation helpers ───────────────────────────────────────

const VAULT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const isValidVaultId = (value: string): boolean => VAULT_ID_RE.test(value)

const requireValidVaultId = (req: Request, res: Response, next: NextFunction): void => {
  if (!isValidVaultId(req.params.vaultId)) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Vault id must be a valid UUID' } })
    return
  }
  next()
}

const MILESTONE_ID_RE = /^ms-[0-9]+-[a-z0-9]+$/i
const isValidMilestoneId = (value: string): boolean => MILESTONE_ID_RE.test(value)

const requireValidMilestoneId = (req: Request, res: Response, next: NextFunction): void => {
  if (!isValidMilestoneId(req.params.id)) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Milestone id is malformed' } })
    return
  }
  next()
}

const resolveActorUserId = (req: Request): string | null =>
  req.user?.userId ?? req.apiKeyAuth?.userId ?? null

const NETWORK_RE = /^(mainnet|testnet|devnet)$/i
const WALLET_RE = /^0x[a-fA-F0-9]{40}$/i

// x-wallet-address is a client hint only: it is format-checked to surface
// disconnected-wallet errors, but it never grants access. Authorization relies
// on the verified JWT/API-key identity in req.user / req.apiKeyAuth.
const requireWalletIdentity = (req: Request, res: Response, next: NextFunction): void => {
  const wallet = req.header('x-wallet-address')
  if (!wallet || !WALLET_RE.test(wallet)) {
    res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Missing or invalid wallet identity (disconnected wallet)' } })
    return
  }
  const network = req.header('x-network-id')
  if (!network || !NETWORK_RE.test(network)) {
    res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Missing or invalid network identifier (wrong-network)' } })
    return
  }
  next()
}

function assertValidMilestoneResponse(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('malformed response: must be a JSON object')
  }

  const checkNumbersAndTampering = (target: Record<string, unknown>, depth = 0) => {
    if (depth > 10) return; // guard against deep nesting
    for (const key in target) {
      const val = target[key];
      if (typeof val === 'number') {
        if (!Number.isFinite(val) || Number.isNaN(val)) {
          throw new Error(`malformed response: invalid numeric value at ${key}`)
        }
      } else if (val && typeof val === 'object') {
        checkNumbersAndTampering(val as Record<string, unknown>, depth + 1);
      }
    }
  }

  checkNumbersAndTampering(value as Record<string, unknown>);
}

export const milestonesRouter = Router({ mergeParams: true })

async function handleIdempotency<_T>(
  req: Request,
  res: Response,
  next: NextFunction,
  actorUserId: string,
  owner: OwnerContext,
  handler: () => Promise<{ status: number; body: Record<string, unknown> }>
) {
  const rawIdempotencyKey = req.header('idempotency-key') ?? null
  let scopedIdempotencyKey: string | null = null

  if (rawIdempotencyKey) {
    const validation = validateIdempotencyKey(rawIdempotencyKey)
    if (!validation.valid) {
      res.status(400).json({ error: { code: validation.code, message: validation.error } })
      return
    }
    scopedIdempotencyKey = scopeIdempotencyKey(actorUserId, rawIdempotencyKey)
  }

  const requestHash = hashRequestPayload(req.body)

  if (scopedIdempotencyKey) {
    try {
      const cached = await getIdempotentResponse(scopedIdempotencyKey, requestHash, owner)
      if (cached) {
        try {
          assertValidMilestoneResponse(cached)
        } catch {
          return res.status(500).json({ error: 'Stored idempotency response is malformed' })
        }
        return res.status(200).json({ ...cached, idempotency: { key: rawIdempotencyKey, replayed: true } })
      }
    } catch (error) {
      if (error instanceof IdempotencyConflictError) {
        return res.status(409).json({ error: { code: 'IDEMPOTENCY_CONFLICT', message: error.message } })
      }
      if (error instanceof IdempotencyOwnerMismatchError) {
        return res.status(409).json({ error: { code: 'IDEMPOTENCY_OWNER_MISMATCH', message: error.message } })
      }
      return next(error)
    }
  }

  try {
    const result = await handler()
    assertValidMilestoneResponse(result.body)
    
    if (scopedIdempotencyKey) {
      await saveIdempotentResponse(scopedIdempotencyKey, requestHash, '', result.body, owner)
    }

    return res.status(result.status).json({ ...result.body, idempotency: { key: rawIdempotencyKey, replayed: false } })
  } catch (error) {
    if (scopedIdempotencyKey) {
      failPendingIdempotentResponse(scopedIdempotencyKey, requestHash, error, owner)
    }
    return next(error)
  }
}

// POST /api/vaults/:vaultId/milestones
milestonesRouter.post('/', authenticate, requireWalletIdentity, requireUser, requireValidVaultId, async (req: Request, res: Response, next: NextFunction) => {
  const actorUserId = resolveActorUserId(req)
  if (!actorUserId) {
    res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Authentication required' } })
    return
  }

  const owner: OwnerContext = {
    userId: req.user?.userId ?? req.apiKeyAuth?.userId ?? null,
    orgId: req.apiKeyAuth?.orgId ?? req.user?.enterpriseId ?? null,
  }

  await handleIdempotency(req, res, next, actorUserId, owner, async () => {
    const { vaultId } = req.params
    const vault = await getVaultById(vaultId)

    if (!vault) {
      throw AppError.notFound('Vault not found')
    }
    
    // Explicit authorization check to ensure the caller actually owns this vault.
    // Mirrors the vaults route: the vault creator, an org-scoped principal whose
    // org matches the vault's org, or an admin may manage the vault's milestones.
    const isOwner = (owner.userId && vault.creator === owner.userId) ||
                    (owner.orgId && vault.orgId === owner.orgId) ||
                    req.user?.role === UserRole.ADMIN;
                    
    if (!isOwner) {
      throw AppError.forbidden('Unauthorized: you do not own this vault')
    }

    if (vault.status !== 'active') {
      throw AppError.conflict('Cannot add milestones to a non-active vault')
    }

    // Validate milestone fields using the same schema as vault creation.
    const parsed = parseMilestoneInput(req.body)
    if (!parsed.success) {
      throw AppError.badRequest('Invalid milestone payload', flattenZodErrors(parsed.error))
    }

    const { title, description, dueDate, amount } = parsed.data

    const { approvalThreshold = 1 } = req.body as { approvalThreshold?: number }
    if (!Number.isInteger(approvalThreshold) || approvalThreshold < 1) {
      throw AppError.badRequest('approvalThreshold must be a positive integer')
    }

    const milestone = createMilestoneWithThreshold(
      vaultId,
      // Use title + optional description as the canonical description stored on the record.
      description ? `${title}: ${description}` : title,
      approvalThreshold,
      vault.verifier,
    )
    return { status: 201, body: { ...milestone, title, description, dueDate, amount } }
  })
})

// GET /api/vaults/:vaultId/milestones
milestonesRouter.get('/', authenticate, requireUser, requireValidVaultId, requireVaultReadAccess, async (req: Request, res: Response, next: NextFunction) => {
  const { vaultId } = req.params
  const vault = res.locals.vault ?? (await getVaultById(vaultId))

  if (!vault) {
    return next(AppError.notFound('Vault not found'))
  }

  const defaultLimit = 20
  const maxLimit = 100
  const limitRaw = req.query.limit
  const offsetRaw = req.query.offset
  const limit = Math.min(Math.max(typeof limitRaw === 'string' ? parseInt(limitRaw, 10) || defaultLimit : defaultLimit, 1), maxLimit)
  const offset = Math.max(typeof offsetRaw === 'string' ? parseInt(offsetRaw, 10) || 0 : 0, 0)

  interface MilestoneListItem {
    id: string
    vault_id: string
    title?: string
    description?: string | null
    status?: string
    created_at?: Date | string
    updated_at?: Date | string
  }

  let milestones: MilestoneListItem[]
  if (!getPgPool()) {
    const rawMilestones = (vault.milestones ?? []) as Array<{
      id: string
      vaultId?: string
      title?: string
      description?: string | null
      status?: string
      createdAt?: string
      updatedAt?: string
    }>
    milestones = rawMilestones.map((m) => ({
      id: m.id,
      vault_id: m.vaultId ?? vaultId,
      title: m.title,
      description: m.description,
      status: m.status ?? 'pending',
      created_at: m.createdAt,
      updated_at: m.updatedAt ?? m.createdAt,
    }))
  } else {
    try {
      milestones = await milestoneRepo.listByVault(vaultId)
    } catch (error) {
      console.error('Failed to fetch milestones for vault from PostgreSQL', {
        vaultId,
        error: error instanceof Error ? error.message : String(error),
      })
      return next(error)
    }
  }
  const totalCount = milestones.length

  res.setHeader('X-Total-Count', String(totalCount))
  res.setHeader('Cache-Control', 'private, max-age=30')

  const pagedMilestones = milestones.slice(offset, offset + limit)
  res.json({
    milestones: pagedMilestones.map((m) => ({
      id: m.id,
      vaultId: m.vault_id,
      title: m.title,
      description: m.description,
      status: m.status,
      createdAt: m.created_at,
      updatedAt: m.updated_at,
    }))
  })
})

// PATCH /api/vaults/:vaultId/milestones/:id/verify
milestonesRouter.patch('/:id/verify', authenticate, requireWalletIdentity, requireVerifier, requireValidVaultId, requireValidMilestoneId, async (req: Request, res: Response, next: NextFunction) => {
  const actorUserId = resolveActorUserId(req)
  if (!actorUserId) {
    res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Authentication required' } })
    return
  }

  const owner: OwnerContext = {
    userId: req.user?.userId ?? req.apiKeyAuth?.userId ?? null,
    orgId: req.apiKeyAuth?.orgId ?? req.user?.enterpriseId ?? null,
  }

  await handleIdempotency(req, res, next, actorUserId, owner, async () => {
    const { vaultId, id } = req.params

    const vault = await getVaultById(vaultId)
    if (!vault) {
      throw AppError.notFound('Vault not found')
    }

    const milestone = getMilestoneById(id)
    if (!milestone || milestone.vaultId !== vaultId) {
      throw AppError.notFound('Milestone not found')
    }

    let verified
    try {
      verified = verifyMilestone(id, actorUserId)
    } catch (error) {
      if (error instanceof VerifierAuthorizationError) {
        throw error.code === 'ALREADY_SETTLED'
          ? AppError.conflict(error.message)
          : AppError.forbidden(error.message)
      }
      throw error
    }
    if (!verified) {
      throw AppError.notFound('Milestone not found')
    }

    let vaultCompleted = false
    if (allMilestonesVerified(vaultId) && vault.status === 'active') {
      const trxResult = await db.transaction(async (trx) => {
        return await transitionVaultStatus(trx, vaultId, 'completed')
      })
      vaultCompleted = trxResult.success
    }

    return { status: 200, body: { milestone: verified, vaultCompleted } }
  })
})

const EVIDENCE_HASH_RE = /^[0-9a-f]{32,128}$/i

// POST /api/vaults/:vaultId/milestones/:id/validate
milestonesRouter.post('/:id/validate', authenticate, requireWalletIdentity, requireVerifier, requireValidVaultId, requireValidMilestoneId, async (req: Request, res: Response, next: NextFunction) => {
  const actorUserId = resolveActorUserId(req)
  if (!actorUserId) {
    res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Authentication required' } })
    return
  }

  const owner: OwnerContext = {
    userId: req.user?.userId ?? req.apiKeyAuth?.userId ?? null,
    orgId: req.apiKeyAuth?.orgId ?? req.user?.enterpriseId ?? null,
  }

  await handleIdempotency(req, res, next, actorUserId, owner, async () => {
    const { vaultId, id } = req.params
    const validatorUserId = actorUserId
    const { evidenceHash } = req.body as { evidenceHash?: string }

    if (!evidenceHash || !evidenceHash.trim()) {
      throw AppError.badRequest('evidenceHash is required')
    }

    const cleanEvidenceHash = evidenceHash.trim().toLowerCase()
    if (!EVIDENCE_HASH_RE.test(cleanEvidenceHash)) {
      throw AppError.validation('evidenceHash must be a valid hex string (32–128 characters)')
    }

    // Use DB-backed vault
    const vault = await getVaultById(vaultId)
    if (!vault) {
      throw AppError.notFound('Vault not found')
    }

    const milestone = getMilestoneById(id)
    if (!milestone || milestone.vaultId !== vaultId) {
      throw AppError.notFound('Milestone not found')
    }

    const result = validateMilestone(id, validatorUserId, cleanEvidenceHash)
    if (!result.success) {
      if (result.error === 'Milestone already validated') {
        throw AppError.conflict('Milestone already validated')
      }
      if (/already settled|already validated/i.test(result.error ?? '')) {
        throw AppError.conflict(result.error!)
      }
      if (/assigned verifier|not assigned/i.test(result.error ?? '')) {
        throw AppError.forbidden('Unauthorized: only assigned verifier can validate')
      }
      throw AppError.badRequest(result.error!)
    }

    let vaultCompleted = false
    if (allMilestonesVerified(vaultId) && vault.status === 'active') {
      // Use DB-backed transition
      const trxResult = await db.transaction(async (trx) => {
        return await transitionVaultStatus(trx, vaultId, 'completed')
      })
      vaultCompleted = trxResult.success
    }

    return { status: 200, body: { milestone: result.milestone, vaultCompleted } }
  })
})

// POST /api/vaults/:vaultId/milestones/:id/approve
// Multi-verifier approval endpoint with duplicate-vote prevention
milestonesRouter.post('/:id/approve', authenticate, requireWalletIdentity, requireVerifier, requireValidVaultId, requireValidMilestoneId, async (req: Request, res: Response, next: NextFunction) => {
  const actorUserId = resolveActorUserId(req)
  if (!actorUserId) {
    res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Authentication required' } })
    return
  }

  const owner: OwnerContext = {
    userId: req.user?.userId ?? req.apiKeyAuth?.userId ?? null,
    orgId: req.apiKeyAuth?.orgId ?? req.user?.enterpriseId ?? null,
  }

  await handleIdempotency(req, res, next, actorUserId, owner, async () => {
    try {
      const { vaultId, id } = req.params
      const verifierUserId = actorUserId
      const { approvalStatus } = req.body as { approvalStatus?: string }

      // Validate input
      if (approvalStatus !== 'approved' && approvalStatus !== 'rejected') {
        throw AppError.badRequest('approvalStatus must be "approved" or "rejected"')
      }

      // Check vault exists
      const vault = await getVaultById(vaultId)
      if (!vault) {
        throw AppError.notFound('Vault not found')
      }

      // Check milestone exists and belongs to vault
      const milestone = getMilestoneById(id)
      if (!milestone || milestone.vaultId !== vaultId) {
        throw AppError.notFound('Milestone not found')
      }

      // Reject approvals from non-active verifiers (historical votes remain intact).
      // Only `approved` verifiers may vote; pending, suspended, and deactivated
      // verifiers are excluded from the quorum.
      const verifier = await getVerifierProfile(verifierUserId)
      if (verifier && verifier.status !== 'approved') {
        throw AppError.forbidden('Only approved verifiers may cast milestone approvals')
      }

      const authorization = validateMilestoneMultiVerifier(
        id,
        verifierUserId,
        verifier?.status,
      )
      if (!authorization.success) {
        throw AppError.forbidden(authorization.error ?? 'Verifier is not authorized for this queue item')
      }

      // Check if verifier has already voted (duplicate vote prevention)
      const hasVoted = await hasVerifierVoted(id, verifierUserId)

      if (hasVoted) {
        throw AppError.conflict('Verifier has already voted on this milestone')
      }

      // Reject late votes on already-settled milestones (using cached milestone)
      const approvalThreshold = milestone.approvalThreshold || 1
      const totalVerifiers = (milestone as { totalVerifiers?: number }).totalVerifiers

      const priorProgress = await getMilestoneApprovalProgress(id, approvalThreshold, totalVerifiers)
      if (priorProgress.isComplete || priorProgress.isRejected) {
        throw AppError.conflict('Milestone is already settled')
      }

      // Record the approval
      const approval = await recordMilestoneApproval(id, verifierUserId, approvalStatus)

      addMilestoneEvent({
        userId: verifierUserId,
        vaultId,
        name: 'milestone.approval.recorded',
        status: 'success',
        timestamp: new Date().toISOString(),
      })

      // Get updated approval progress
      const approvalProgress = await getMilestoneApprovalProgress(id, approvalThreshold, totalVerifiers)

      // Settle milestone state
      let milestoneCompleted = false
      let vaultCompleted = false

      if (approvalProgress.isComplete) {
        milestoneCompleted = true
        milestone.verified = true
        milestone.verifiedAt = new Date().toISOString()
        milestone.verifiedBy = verifierUserId

        addMilestoneEvent({
          userId: verifierUserId,
          vaultId,
          name: 'milestone.settled',
          status: 'success',
          timestamp: milestone.verifiedAt,
        })

        // Build approval/rejection counts for veto-aware vault check
        const vaultMilestones = getMilestonesByVaultId(vaultId)
        const approvalCounts: Record<string, number> = {}
        const rejectionCounts: Record<string, number> = {}
        const totalVerifierCounts: Record<string, number> = {}

        await Promise.all(vaultMilestones.map(async (m) => {
          const votes = await getMilestoneApprovals(m.id)
          approvalCounts[m.id] = votes.approved.length
          rejectionCounts[m.id] = votes.rejected.length
          const n = (m as { totalVerifiers?: number }).totalVerifiers
          if (n !== undefined) totalVerifierCounts[m.id] = n
        }))

        if (allMilestonesMetThreshold(vaultId, approvalCounts, rejectionCounts, totalVerifierCounts) && vault.status === 'active') {
          // Use DB-backed transition
          const trxResult = await db.transaction(async (trx) => {
            return await transitionVaultStatus(trx, vaultId, 'completed')
          })
          vaultCompleted = trxResult.success
        }
      }

      return {
        status: 201,
        body: {
          approval,
          approvalProgress,
          milestone: {
            ...milestone,
            approvalThreshold,
          },
          milestoneCompleted,
          vaultCompleted,
        }
      }
    } catch (error) {
      if (error instanceof DuplicateVerifierVoteError) {
        throw AppError.conflict(error.message)
      }
      throw error
    }
  })
})

// GET /api/vaults/:vaultId/milestones/:id/approval-status
// Get detailed approval status for a milestone (requires authentication)
milestonesRouter.get('/:id/approval-status', authenticate, requireUser, requireValidVaultId, requireVaultReadAccess, requireValidMilestoneId, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { vaultId, id } = req.params

    const vault = res.locals.vault ?? (await getVaultById(vaultId))
    if (!vault) {
      return next(AppError.notFound('Vault not found'))
    }

    interface ApprovalStatusMilestone {
      id: string
      vault_id: string
      description?: string | null
      criteria?: unknown
    }

    let milestone: ApprovalStatusMilestone | null = null
    try {
      milestone = (await milestoneRepo.getById(id)) ?? null
    } catch {
      // In-memory fallback
      const rawMilestones = (vault.milestones ?? []) as Array<{
        id: string
        vaultId?: string
        description?: string | null
      }>
      const found = rawMilestones.find((m) => m.id === id)
      if (found) {
        milestone = {
          id: found.id,
          vault_id: found.vaultId ?? vaultId,
          description: found.description,
          criteria: { approvalThreshold: 1 },
        }
      }
    }
    if (!milestone || milestone.vault_id !== vaultId) {
      return next(AppError.notFound('Milestone not found'))
    }

    const approvalThreshold = (milestone.criteria && typeof milestone.criteria === 'object' && 'approvalThreshold' in milestone.criteria)
      ? Number((milestone.criteria as { approvalThreshold?: number }).approvalThreshold ?? 1)
      : 1

    let approvalProgress: Record<string, unknown> = {
      approvedCount: 0,
      approvalThreshold,
      isApproved: false,
      approvals: [],
    }
    try {
      approvalProgress = await getMilestoneApprovalProgress(id, approvalThreshold)
    } catch {
      // In-memory fallback
    }

    res.json({
      milestone: {
        id: milestone.id,
        vaultId: milestone.vault_id,
        description: milestone.description,
        approvalThreshold,
      },
      approvalStatus: approvalProgress,
    })
  } catch (error) {
    next(error)
  }
})
