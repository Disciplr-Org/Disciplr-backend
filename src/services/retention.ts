import db from '../db/index.js'
import type { Knex } from 'knex'
import { MAX_ATTEMPTS } from './outboxRelay.js'

export type PurgeSoftDeletedVaultsResult = {
  deletedVaults: number
  deletedMilestones: number
}

const DEFAULT_RETENTION_AGE_MS = 30 * 24 * 60 * 60 * 1000 // 30 days

const validateOrganizationId = (organizationId: string): void => {
  if (typeof organizationId !== 'string' || organizationId.trim() === '') {
    throw new Error('organizationId is required')
  }
}

const getGlobalRetentionAgeMs = (): number | undefined => {
  const rawValue = process.env.RETENTION_PURGE_AGE_MS
  if (rawValue === undefined || rawValue.trim() === '') {
    return undefined
  }

  const parsed = Number(rawValue)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error('RETENTION_PURGE_AGE_MS must be a non-negative integer')
  }

  return Math.floor(parsed)
}

const resolvePerOrgRetentionAgeMs = async (
  organizationId: string,
  knexInstance: typeof db | Knex,
): Promise<number> => {
  const org = await knexInstance('organizations')
    .select('metadata')
    .where('id', organizationId)
    .first()

  const orgRetention = org?.metadata?.retention_purge_age_ms
  if (typeof orgRetention === 'number' && Number.isFinite(orgRetention) && orgRetention >= 0) {
    return Math.floor(orgRetention)
  }

  return DEFAULT_RETENTION_AGE_MS
}

export const purgeSoftDeletedVaults = async (
  organizationId: string,
  batchSize = 500,
  knexInstance: typeof db | Knex = db,
  retentionAgeMs?: number,
): Promise<PurgeSoftDeletedVaultsResult> => {
  validateOrganizationId(organizationId)

  if (!Number.isFinite(batchSize) || batchSize <= 0) {
    throw new Error('batchSize must be a positive integer')
  }

  const effectiveRetentionAgeMs =
    retentionAgeMs !== undefined
      ? retentionAgeMs
      : getGlobalRetentionAgeMs() ?? (await resolvePerOrgRetentionAgeMs(organizationId, knexInstance))

  return await knexInstance.transaction(async (trx) => {
    const cutoffDate =
      effectiveRetentionAgeMs > 0
        ? new Date(Date.now() - effectiveRetentionAgeMs)
        : undefined

    let query = trx('vaults')
      .where({ organization_id: organizationId })
      .whereNotNull('deleted_at')

    if (cutoffDate) {
      query = query.where('deleted_at', '<=', cutoffDate)
    }

    const vaultIds = await query.limit(batchSize).pluck('id')

    if (vaultIds.length === 0) {
      return { deletedVaults: 0, deletedMilestones: 0 }
    }

    const milestonesCountRow = await trx('milestones')
      .whereIn('vault_id', vaultIds)
      .count<{ total: string }>('id as total')
      .first()

    const deletedMilestones = Number(milestonesCountRow?.total ?? 0)

    const deletedVaults = await trx('vaults').whereIn('id', vaultIds).delete()

    return {
      deletedVaults,
      deletedMilestones,
    }
  })
}

export type PurgeProcessedOutboxOptions = {
  olderThanMs?: number
  batchSize?: number
}

export type PurgeDeliveryAttemptsOptions = {
  olderThanMs?: number
  batchSize?: number
}

const DEFAULT_OPERATIONAL_PURGE_BATCH_SIZE = 500

const getEnvRetentionAgeMs = (envName: string, fallback: number): number => {
  const rawValue = process.env[envName]
  if (rawValue === undefined || rawValue.trim() === '') {
    return fallback
  }

  const parsed = Number(rawValue)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${envName} must be a non-negative integer`)
  }

  return Math.floor(parsed)
}

const resolvePurgeWindow = (
  explicitOlderThanMs: number | undefined,
  envName: string,
): number => {
  const olderThanMs = explicitOlderThanMs ?? getEnvRetentionAgeMs(envName, DEFAULT_RETENTION_AGE_MS)
  if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
    throw new Error('olderThanMs must be a non-negative integer')
  }
  return Math.floor(olderThanMs)
}

const resolvePurgeBatchSize = (batchSize: number | undefined): number => {
  const resolved = batchSize ?? DEFAULT_OPERATIONAL_PURGE_BATCH_SIZE
  if (!Number.isFinite(resolved) || resolved <= 0) {
    throw new Error('batchSize must be a positive integer')
  }
  return Math.floor(resolved)
}

export const purgeProcessedOutbox = async (
  options: PurgeProcessedOutboxOptions = {},
  knexInstance: typeof db | Knex = db,
): Promise<number> => {
  const olderThanMs = resolvePurgeWindow(options.olderThanMs, 'OUTBOX_RETENTION_MS')
  const batchSize = resolvePurgeBatchSize(options.batchSize)

  let totalDeleted = 0
  for (;;) {
    const deletableIds = knexInstance('vault_outbox')
      .select('id')
      .where('processed', true)
      .whereNotNull('processed_at')
      .where('attempts', '<', MAX_ATTEMPTS)
      .whereRaw("processed_at < now() - (? * interval '1 millisecond')", [olderThanMs])
      .orderBy('id', 'asc')
      .limit(batchSize)

    const deleted = await knexInstance('vault_outbox')
      .where('processed', true)
      .whereNotNull('processed_at')
      .where('attempts', '<', MAX_ATTEMPTS)
      .whereIn('id', deletableIds)
      .delete()

    totalDeleted += Number(deleted)
    if (Number(deleted) < batchSize) {
      break
    }
  }

  return totalDeleted
}

export const purgeDeliveryAttempts = async (
  options: PurgeDeliveryAttemptsOptions = {},
  knexInstance: typeof db | Knex = db,
): Promise<number> => {
  const olderThanMs = resolvePurgeWindow(options.olderThanMs, 'WEBHOOK_ATTEMPT_RETENTION_MS')
  const batchSize = resolvePurgeBatchSize(options.batchSize)

  let totalDeleted = 0
  for (;;) {
    // Only prune attempts that have a newer attempt for the same subscriber, so
    // the latest attempt per subscriber is always retained.
    const deleted = await knexInstance('webhook_delivery_attempts')
      .whereRaw(
        `id IN (
          SELECT older.id
            FROM webhook_delivery_attempts older
           WHERE older.attempted_at < now() - (? * interval '1 millisecond')
             AND EXISTS (
               SELECT 1
                 FROM webhook_delivery_attempts newer
                WHERE newer.subscriber_id = older.subscriber_id
                  AND (
                    newer.attempted_at > older.attempted_at
                    OR (newer.attempted_at = older.attempted_at AND newer.id > older.id)
                  )
             )
           ORDER BY older.attempted_at ASC, older.id ASC
           LIMIT ?
         )`,
        [olderThanMs, batchSize],
      )
      .delete()

    totalDeleted += Number(deleted)
    if (Number(deleted) < batchSize) {
      break
    }
  }

  return totalDeleted
}
