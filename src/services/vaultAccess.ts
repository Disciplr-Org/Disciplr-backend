import type { Request, Response, NextFunction, RequestHandler } from 'express'
import { getVaultById } from './vaultStore.js'
import { UserRole } from '../types/user.js'
import { getEffectiveOrgMembership } from './membership.js'
import db from '../db/index.js'
import type { PersistedVault } from '../types/vaults.js'

export interface VaultActor {
  userId?: string | null
  role?: string | null
  orgId?: string | null
  orgRole?: string | null
  walletAddress?: string | null
}

/**
 * Resolves the acting principal from verified auth context (JWT or API-key).
 */
export function resolveVaultActor(req: Request): VaultActor {
  const userId = req.user?.userId ?? req.apiKeyAuth?.userId ?? null
  const role = req.user?.role ?? null
  const orgId = req.apiKeyAuth?.orgId ?? req.user?.enterpriseId ?? req.orgId ?? null
  // Wallet identity for authorization comes only from the verified JWT claim.
  // The client-supplied x-wallet-address header is never trusted here.
  const walletAddress = req.user?.walletAddress ?? null

  return {
    userId,
    role,
    orgId,
    walletAddress,
  }
}

/**
 * Synchronous authorisation check: can the given actor read this vault?
 *
 * Readers are:
 * - Admins (can also read soft-deleted vaults)
 * - Creator
 * - Vault primary verifier
 * - Milestone verifiers (milestones.verifier_user_id or multi-verifier tables)
 * - Org members with a read role ('owner', 'admin', 'member') when organization_id is set
 *
 * Soft-deleted vaults stay hidden (returns false) for all non-admins, including creators.
 */
type VerifierRef = string | { userId?: string | null; verifier_user_id?: string | null; verifierUserId?: string | null }

interface ReadableMilestone {
  id?: string
  verifierUserId?: string | null
  verifier_user_id?: string | null
  verifiers?: VerifierRef[]
  approvals?: VerifierRef[]
}

export interface ReadableVault {
  creator?: string | null
  verifier?: string | null
  deletedAt?: string | Date | null
  deleted_at?: string | Date | null
  organization_id?: string | null
  orgId?: string | null
  milestones?: ReadableMilestone[]
  verifiers?: VerifierRef[]
  verifierUserIds?: string[]
}

export function canReadVault(
  actor: VaultActor | null | undefined,
  vault: PersistedVault | ReadableVault | null | undefined,
): boolean {
  if (!vault) return false
  const v = vault as ReadableVault

  const isAdmin =
    actor?.role === UserRole.ADMIN ||
    actor?.role === 'ADMIN' ||
    actor?.role?.toUpperCase() === 'ADMIN'

  // Soft-deleted vaults stay hidden even from creators, unless they are an admin.
  const isDeleted = Boolean(v.deletedAt || v.deleted_at)
  if (isDeleted && !isAdmin) {
    return false
  }

  // Admins can read any vault (including soft-deleted).
  if (isAdmin) {
    return true
  }

  if (!actor) return false

  const actorIds = [actor.userId, actor.walletAddress].filter(Boolean) as string[]

  // 1. Vault creator
  if (v.creator && actorIds.includes(v.creator)) {
    return true
  }

  // 2. Primary verifier
  if (v.verifier && actorIds.includes(v.verifier)) {
    return true
  }

  // 3. Verifiers assigned through milestones.verifier_user_id or multi-verifier tables
  if (Array.isArray(v.milestones)) {
    for (const m of v.milestones) {
      if (m.verifierUserId && actorIds.includes(m.verifierUserId)) {
        return true
      }
      if (m.verifier_user_id && actorIds.includes(m.verifier_user_id)) {
        return true
      }
      if (Array.isArray(m.verifiers)) {
        for (const verifier of m.verifiers) {
          const id = typeof verifier === 'string' ? verifier : (verifier.userId || verifier.verifier_user_id || verifier.verifierUserId)
          if (id && actorIds.includes(id)) {
            return true
          }
        }
      }
      if (Array.isArray(m.approvals)) {
        for (const a of m.approvals) {
          const id = typeof a === 'string' ? a : (a.verifier_user_id || a.verifierUserId || a.userId)
          if (id && actorIds.includes(id)) {
            return true
          }
        }
      }
    }
  }

  if (Array.isArray(v.verifiers)) {
    for (const verifier of v.verifiers) {
      const id = typeof verifier === 'string' ? verifier : (verifier.userId || verifier.verifier_user_id || verifier.verifierUserId)
      if (id && actorIds.includes(id)) {
        return true
      }
    }
  }

  if (Array.isArray(v.verifierUserIds)) {
    for (const id of v.verifierUserIds) {
      if (actorIds.includes(id)) {
        return true
      }
    }
  }

  // 4. Org members with a read role when organization_id is set
  const vaultOrgId = v.organization_id ?? v.orgId
  if (vaultOrgId) {
    const validReadRoles = ['owner', 'admin', 'member']

    if (actor.orgId === vaultOrgId) {
      if (!actor.orgRole || validReadRoles.includes(actor.orgRole.toLowerCase())) {
        return true
      }
    }
  }

  return false
}

/**
 * Express middleware helper that loads the vault once, verifies read authorization,
 * stores the vault on `res.locals.vault`, and returns 404 when access is denied or not found.
 */
export const requireVaultReadAccess: RequestHandler = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const vaultId = req.params.vaultId || req.params.id
    if (!vaultId) {
      res.status(404).json({ error: 'Vault not found' })
      return
    }

    const vault = await getVaultById(vaultId)
    if (!vault) {
      res.status(404).json({ error: 'Vault not found' })
      return
    }

    const actor = resolveVaultActor(req)

    // If vault is org-scoped and actor has a userId but no orgRole yet, check DB
    const vaultOrgId = vault.organization_id ?? vault.orgId
    if (vaultOrgId && actor.userId && !actor.orgRole) {
      const membership = await getEffectiveOrgMembership(vaultOrgId, actor.userId)
      if (membership) {
        actor.orgId = vaultOrgId
        actor.orgRole = membership.role
      }
    }

    // Check multi-verifier approvals table if not yet authorized and DB available
    let hasAccess = canReadVault(actor, vault)
    if (!hasAccess && actor.userId && vault.milestones?.length) {
      try {
        const milestoneIds = vault.milestones.map((m) => m.id)
        const approval = await db('milestone_approvals')
          .whereIn('milestone_id', milestoneIds)
          .andWhere({ verifier_user_id: actor.userId })
          .first()
        if (approval) {
          hasAccess = true
        }
      } catch {
        // DB not available
      }
    }

    if (!hasAccess) {
      res.status(404).json({ error: 'Vault not found' })
      return
    }

    res.locals.vault = vault
    next()
  } catch (err) {
    next(err)
  }
}
