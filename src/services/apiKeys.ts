import { Buffer } from 'node:buffer'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import argon2 from 'argon2'
import type { Pool } from 'pg'
import { ApiScope, type ApiKeyAuthContext, type ApiKeyRecord } from '../types/auth.js'
import { utcNow } from '../utils/timestamps.js'
import { getPgPool } from '../db/pool.js'

interface CreateApiKeyInput {
  userId?: string
  orgId?: string
  label: string
  scopes: ApiScope[]
  expiresAt?: string | null
}

interface RotateApiKeyInput {
  apiKeyId: string
  userId: string
  graceSeconds?: number
}

type ApiKeyValidationResult =
  | { valid: true; context: ApiKeyAuthContext; usingPreviousSecret?: boolean }
  | { valid: false; reason: 'malformed' | 'invalid' | 'revoked' | 'expired' | 'forbidden' }

interface ApiKeyRow {
  id: string
  user_id: string | null
  org_id: string | null
  key_hash: string
  label: string
  scopes: string[] | string | null
  created_at: string | Date
  revoked_at: string | Date | null
  expires_at?: string | Date | null
  last_used_at?: string | Date | null
  request_count?: number | null
  last_ip?: string | null
  previous_key_hash?: string | null
  previous_valid_until?: string | Date | null
}

interface ApiKeyRepository {
  create(record: ApiKeyRecord): Promise<void>
  listForUser(userId: string): Promise<ApiKeyRecord[]>
  listForOrg(orgId: string): Promise<ApiKeyRecord[]>
  getById(id: string): Promise<ApiKeyRecord | null>
  update(record: ApiKeyRecord): Promise<ApiKeyRecord>
  findByIdForUser(id: string, userId: string): Promise<ApiKeyRecord | null>
  findByHashPrefix(prefix: string): Promise<ApiKeyRecord[]>
  /**
   * Null out previous_key_hash and previous_valid_until for all rows whose
   * previous_valid_until is non-null and before `now`, up to `limit` rows.
   * Returns the count of rows updated.
   */
  clearExpiredPrevious(now: string, limit: number): Promise<number>
  reset(): Promise<void>
}

const API_KEY_PREFIX = 'dsk'
const HASH_PREFIX_LENGTH = 12
const memoryApiKeys = new Map<string, ApiKeyRecord>()

const hashSecret = (secret: string): string => createHash('sha256').update(secret).digest('hex')

// Argon2id parameters tuned per docs/api-keys.md (memory in KiB)
const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 1 << 16, // 65536 KiB = 64 MiB
  timeCost: 3,
  parallelism: 1,
}

const getHashPrefix = (hash: string): string => hash.slice(0, HASH_PREFIX_LENGTH)

const buildApiKeyValue = (id: string, secret: string): string => `${API_KEY_PREFIX}_${id}.${secret}`

const parseApiKey = (apiKey: string): { apiKeyId: string; secret: string } | null => {
  const match = new RegExp(`^${API_KEY_PREFIX}_([^\\.]+)\\.(.+)$`).exec(apiKey.trim())
  if (!match) {
    return null
  }

  return { apiKeyId: match[1], secret: match[2] }
}

const validApiScopes = new Set(Object.values(ApiScope))

const normalizeScopes = (scopes: string[]): ApiScope[] => {
  return Array.from(new Set(scopes.map((scope) => scope.trim()).filter(Boolean))).filter((scope): scope is string => validApiScopes.has(scope as unknown as ApiScope)).sort() as ApiScope[]
}

const normalizeScopeColumn = (scopes: string[] | string | null): ApiScope[] => {
  if (Array.isArray(scopes)) {
    return normalizeScopes(scopes)
  }

  if (typeof scopes !== 'string' || !scopes.trim()) {
    return []
  }

  return normalizeScopes(
    scopes
      .split(',')
      .map((scope) => scope.trim())
      .filter(Boolean),
  )
}

const redactApiKeyForLogs = (apiKey: string | undefined): string => {
  if (!apiKey) {
    return 'none'
  }

  const parsed = parseApiKey(apiKey)
  if (!parsed) {
    return 'invalid-format'
  }

  return `${API_KEY_PREFIX}_${parsed.apiKeyId}.***`
}

const asIsoString = (value: string | Date | null | undefined): string | null => {
  if (!value) {
    return null
  }

  return typeof value === 'string' ? value : value.toISOString()
}

const toRecord = (row: ApiKeyRow): ApiKeyRecord => ({
  id: row.id,
  userId: row.user_id,
  orgId: row.org_id,
  keyHash: row.key_hash,
  label: row.label,
  scopes: normalizeScopeColumn(row.scopes),
  createdAt: asIsoString(row.created_at)!,
  revokedAt: asIsoString(row.revoked_at),
  expiresAt: asIsoString(row.expires_at),
  lastUsedAt: asIsoString(row.last_used_at),
  requestCount: row.request_count ?? 0,
  lastIp: row.last_ip ?? null,
  previousKeyHash: row.previous_key_hash ?? null,
  previousValidUntil: asIsoString(row.previous_valid_until),
})

const cloneRecord = (record: ApiKeyRecord): ApiKeyRecord => ({
  ...record,
  scopes: [...record.scopes],
  expiresAt: record.expiresAt ?? null,
  lastUsedAt: record.lastUsedAt,
  requestCount: record.requestCount,
  lastIp: record.lastIp,
  previousKeyHash: record.previousKeyHash ?? null,
  previousValidUntil: record.previousValidUntil ?? null,
})

const createMemoryRepository = (): ApiKeyRepository => ({
  async create(record) {
    memoryApiKeys.set(record.id, cloneRecord(record))
  },
  async listForUser(userId) {
    return Array.from(memoryApiKeys.values())
      .filter((record) => record.userId === userId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .map(cloneRecord)
  },
  async listForOrg(orgId) {
    return Array.from(memoryApiKeys.values())
      .filter((record) => record.orgId === orgId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .map(cloneRecord)
  },
  async getById(id) {
    const record = memoryApiKeys.get(id)
    return record ? cloneRecord(record) : null
  },
  async update(record) {
    memoryApiKeys.set(record.id, cloneRecord(record))
    return cloneRecord(record)
  },
  async findByIdForUser(id, userId) {
    const record = memoryApiKeys.get(id)
    if (!record || record.userId !== userId) {
      return null
    }
    return cloneRecord(record)
  },
  async findByHashPrefix(prefix) {
    return Array.from(memoryApiKeys.values())
      .filter(
        (record) =>
          getHashPrefix(record.keyHash) === prefix ||
          (record.previousKeyHash && getHashPrefix(record.previousKeyHash) === prefix),
      )
      .map(cloneRecord)
  },
  async clearExpiredPrevious(now, limit) {
    let count = 0
    for (const record of memoryApiKeys.values()) {
      if (count >= limit) break
      if (record.previousValidUntil && record.previousValidUntil < now) {
        record.previousKeyHash = null
        record.previousValidUntil = null
        count++
      }
    }
    return count
  },
  async reset() {
    memoryApiKeys.clear()
  },
})

const createPgRepository = (pool: Pool): ApiKeyRepository => ({
  async create(record) {
    await pool.query(
      `INSERT INTO api_keys (id, user_id, org_id, key_hash, label, scopes, created_at, revoked_at, last_used_at, request_count, last_ip, previous_key_hash, previous_valid_until)
       VALUES ($1, $2, $3, $4, $5, $6::text[], $7::timestamptz, $8::timestamptz, $9::timestamptz, $10, $11, $12, $13::timestamptz)`,
      [
        record.id,
        record.userId,
        record.orgId,
        record.keyHash,
        record.label,
        record.scopes,
        record.createdAt,
        record.revokedAt,
        record.expiresAt ?? null,
        record.lastUsedAt ?? null,
        record.requestCount ?? 0,
        record.lastIp ?? null,
        record.previousKeyHash ?? null,
        record.previousValidUntil ?? null,
      ],
    )
  },
  async listForUser(userId) {
    const result = await pool.query<ApiKeyRow>(
      `SELECT id, user_id, org_id, key_hash, label, scopes, created_at, revoked_at, last_used_at, request_count, last_ip, previous_key_hash, previous_valid_until
       FROM api_keys
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [userId],
    )

    return result.rows.map(toRecord)
  },
  async listForOrg(orgId) {
    const result = await pool.query<ApiKeyRow>(
      `SELECT id, user_id, org_id, key_hash, label, scopes, created_at, revoked_at, last_used_at, request_count, last_ip, previous_key_hash, previous_valid_until
       FROM api_keys
       WHERE org_id = $1
       ORDER BY created_at DESC`,
      [orgId],
    )

    return result.rows.map(toRecord)
  },
  async getById(id) {
    const result = await pool.query<ApiKeyRow>(
      `SELECT id, user_id, org_id, key_hash, label, scopes, created_at, revoked_at, last_used_at, request_count, last_ip, previous_key_hash, previous_valid_until
       FROM api_keys
       WHERE id = $1
       LIMIT 1`,
      [id],
    )

    return result.rows[0] ? toRecord(result.rows[0]) : null
  },
  async update(record) {
    const result = await pool.query<ApiKeyRow>(
      `UPDATE api_keys
       SET user_id = $2,
           org_id = $3,
           key_hash = $4,
           label = $5,
           scopes = $6::text[],
           created_at = $7::timestamptz,
           revoked_at = $8::timestamptz,
           expires_at = $9::timestamptz,
           last_used_at = $10::timestamptz,
           request_count = $11,
           last_ip = $12
           last_ip = $11,
           previous_key_hash = $12,
           previous_valid_until = $13::timestamptz
       WHERE id = $1
       RETURNING id, user_id, org_id, key_hash, label, scopes, created_at, revoked_at, last_used_at, request_count, last_ip, previous_key_hash, previous_valid_until`,
      [
        record.id,
        record.userId,
        record.orgId,
        record.keyHash,
        record.label,
        record.scopes,
        record.createdAt,
        record.revokedAt,
        record.expiresAt ?? null,
        record.lastUsedAt ?? null,
        record.requestCount ?? 0,
        record.lastIp ?? null,
        record.previousKeyHash ?? null,
        record.previousValidUntil ?? null,
      ],
    )

    return toRecord(result.rows[0])
  },
  async findByIdForUser(id, userId) {
    const result = await pool.query<ApiKeyRow>(
      `SELECT id, user_id, org_id, key_hash, label, scopes, created_at, revoked_at, last_used_at, request_count, last_ip, previous_key_hash, previous_valid_until
       FROM api_keys
       WHERE id = $1 AND user_id = $2
       LIMIT 1`,
      [id, userId],
    )

    return result.rows[0] ? toRecord(result.rows[0]) : null
  },
  async findByHashPrefix(prefix) {
    const result = await pool.query<ApiKeyRow>(
      `SELECT id, user_id, org_id, key_hash, label, scopes, created_at, revoked_at, last_used_at, request_count, last_ip, previous_key_hash, previous_valid_until
       FROM api_keys
       WHERE left(key_hash, $1) = $2 OR left(previous_key_hash, $1) = $2`,
      [HASH_PREFIX_LENGTH, prefix],
    )

    return result.rows.map(toRecord)
  },
  async clearExpiredPrevious(now, limit) {
    const result = await pool.query<{ count: string }>(
      `WITH batch AS (
         SELECT id FROM api_keys
         WHERE previous_valid_until IS NOT NULL
           AND previous_valid_until < $1::timestamptz
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       UPDATE api_keys
       SET previous_key_hash = NULL,
           previous_valid_until = NULL
       FROM batch
       WHERE api_keys.id = batch.id
       RETURNING api_keys.id`,
      [now, limit],
    )
    return result.rowCount ?? 0
  },
  async reset() {
    await pool.query('DELETE FROM api_keys')
  },
})

let repositoryOverride: ApiKeyRepository | null = null

const getRepository = (): ApiKeyRepository => {
  if (repositoryOverride) {
    return repositoryOverride
  }

  const pool = getPgPool()
  return pool ? createPgRepository(pool) : createMemoryRepository()
}

const createApiKeyRecord = async (input: CreateApiKeyInput, secret: string): Promise<ApiKeyRecord> => {
  const fingerprint = hashSecret(secret)
  const argonHash = await argon2.hash(secret, ARGON2_OPTIONS)

  return {
    id: randomUUID(),
    userId: input.userId ?? null,
    orgId: input.orgId ?? null,
    // Store as: <sha256hex>$argon2id$<argon2hash> so existing left(key_hash,12) prefix index remains useful
    keyHash: `${fingerprint}$argon2id$${argonHash}`,
    label: input.label.trim(),
    scopes: normalizeScopes(input.scopes),
    createdAt: utcNow(),
    revokedAt: null,
    expiresAt: input.expiresAt ?? null,
  }
}

const verifyStoredHash = async (stored: string, secret: string, secretHash: string): Promise<boolean> => {
  if (stored.includes('$argon2id$')) {
    const parts = stored.split('$argon2id$')
    const fingerprintPart = parts[0]
    const argonPart = parts.slice(1).join('$argon2id$')

    const fpA = Buffer.from(fingerprintPart, 'hex')
    const fpB = Buffer.from(secretHash, 'hex')
    const fingerprintMatches = fpA.length === fpB.length && timingSafeEqual(fpA, fpB)

    if (fingerprintMatches) {
      try {
        const ok = await argon2.verify(argonPart, secret)
        if (ok) return true
      } catch {
        // verify failure
      }
    }
    return false
  }

  // Legacy store: plain sha256 fingerprint
  const legacyA = Buffer.from(stored, 'hex')
  const legacyB = Buffer.from(secretHash, 'hex')
  return legacyA.length === legacyB.length && timingSafeEqual(legacyA, legacyB)
}

const findMatchingRecord = async (
  apiKey: string,
): Promise<{ record: ApiKeyRecord; secret: string; usingPreviousSecret?: boolean } | null> => {
  const parsed = parseApiKey(apiKey)
  if (!parsed) {
    return null
  }

  const secretHash = hashSecret(parsed.secret)
  const hashPrefix = getHashPrefix(secretHash)
  let candidates = await getRepository().findByHashPrefix(hashPrefix)

  if (candidates.length === 0 && getRepository().getById) {
    const byId = await getRepository().getById(parsed.apiKeyId)
    if (byId) {
      candidates = [byId]
    }
  }

  for (const candidate of candidates) {
    if (candidate.id !== parsed.apiKeyId) continue

    // 1. Primary current secret match
    if (await verifyStoredHash(candidate.keyHash, parsed.secret, secretHash)) {
      if (!candidate.keyHash.includes('$argon2id$')) {
        const argonHash = await argon2.hash(parsed.secret, ARGON2_OPTIONS)
        candidate.keyHash = `${secretHash}$argon2id$${argonHash}`
        try {
          await getRepository().update(candidate)
        } catch (_err) {
          // ignore
        }
      }
      return { record: candidate, secret: parsed.secret, usingPreviousSecret: false }
    }

    // 2. Previous secret match within grace window
    if (
      candidate.previousKeyHash &&
      candidate.previousValidUntil &&
      candidate.previousValidUntil > utcNow()
    ) {
      if (await verifyStoredHash(candidate.previousKeyHash, parsed.secret, secretHash)) {
        return { record: candidate, secret: parsed.secret, usingPreviousSecret: true }
      }
    }
  }

  return null
}

export const createApiKey = async (
  input: CreateApiKeyInput,
): Promise<{ apiKey: string; record: ApiKeyRecord }> => {
  const secret = randomBytes(32).toString('hex')
  const record = await createApiKeyRecord(input, secret)
  await getRepository().create(record)

  return {
    apiKey: buildApiKeyValue(record.id, secret),
    record: cloneRecord(record),
  }
}

export const listApiKeysForUser = async (userId: string): Promise<ApiKeyRecord[]> => {
  return getRepository().listForUser(userId)
}

export const listApiKeysForOrg = async (orgId: string): Promise<ApiKeyRecord[]> => {
  return getRepository().listForOrg(orgId)
}

export const revokeApiKey = async (apiKeyId: string, userId: string): Promise<ApiKeyRecord | null> => {
  const record = await getRepository().findByIdForUser(apiKeyId, userId)
  if (!record) {
    return null
  }

  if (!record.revokedAt) {
    record.revokedAt = utcNow()
    await getRepository().update(record)
  }

  return cloneRecord(record)
}

export const rotateApiKey = async (
  input: RotateApiKeyInput,
): Promise<{ apiKey: string; record: ApiKeyRecord } | null> => {
  const record = await getRepository().findByIdForUser(input.apiKeyId, input.userId)
  if (!record || record.revokedAt) {
    return null
  }

  const graceSeconds =
    input.graceSeconds !== undefined ? Math.max(0, Math.min(3600, input.graceSeconds)) : 300

  if (graceSeconds > 0) {
    record.previousKeyHash = record.keyHash
    record.previousValidUntil = new Date(Date.now() + graceSeconds * 1000).toISOString()
  } else {
    record.previousKeyHash = null
    record.previousValidUntil = null
  }

  const nextSecret = randomBytes(32).toString('hex')
  const fingerprint = hashSecret(nextSecret)
  const argonHash = await argon2.hash(nextSecret, ARGON2_OPTIONS)
  record.keyHash = `${fingerprint}$argon2id$${argonHash}`
  record.createdAt = utcNow()
  record.revokedAt = null

  const updated = await getRepository().update(record)

  return {
    apiKey: buildApiKeyValue(updated.id, nextSecret),
    record: updated,
  }
}

const pendingUpdates = new Map<string, { lastUsedAt: string; lastIp: string; count: number }>()
let flushTimeout: NodeJS.Timeout | null = null

export const recordApiKeyUsage = (apiKeyId: string, ip: string) => {
  const now = utcNow()
  const existing = pendingUpdates.get(apiKeyId)
  if (existing) {
    existing.lastUsedAt = now
    existing.lastIp = ip
    existing.count += 1
  } else {
    pendingUpdates.set(apiKeyId, { lastUsedAt: now, lastIp: ip, count: 1 })
  }

  if (!flushTimeout) {
    flushTimeout = setTimeout(() => {
      void flushPendingUpdates()
    }, 5000)
    if (flushTimeout.unref) {
      flushTimeout.unref()
    }
  }
}

export const flushPendingUpdates = async (): Promise<void> => {
  if (flushTimeout) {
    clearTimeout(flushTimeout)
    flushTimeout = null
  }

  if (pendingUpdates.size === 0) {
    return
  }

  const updates = Array.from(pendingUpdates.entries())
  pendingUpdates.clear()

  const repo = getRepository()
  if (repositoryOverride) {
    for (const [id, data] of updates) {
      try {
        const record = await repo.getById(id)
        if (record) {
          record.lastUsedAt = data.lastUsedAt
          record.lastIp = data.lastIp
          record.requestCount = (record.requestCount ?? 0) + data.count
          await repo.update(record)
        }
      } catch (err) {
        // ignore
      }
    }
    return
  }

  const pool = getPgPool()
  if (pool) {
    try {
      await Promise.all(
        updates.map(async ([id, data]) => {
          await pool.query(
            `UPDATE api_keys 
             SET last_used_at = $1::timestamptz,
                 request_count = request_count + $2,
                 last_ip = $3
             WHERE id = $4`,
            [data.lastUsedAt, data.count, data.lastIp, id]
          )
        })
      )
    } catch (err) {
      console.error('Failed to flush API key usage updates to PG:', err)
    }
  } else {
    for (const [id, data] of updates) {
      try {
        const record = await repo.getById(id)
        if (record) {
          record.lastUsedAt = data.lastUsedAt
          record.lastIp = data.lastIp
          record.requestCount = (record.requestCount ?? 0) + data.count
          await repo.update(record)
        }
      } catch (err) {
        // ignore
      }
    }
  }
}

export const validateApiKey = async (
  apiKey: string,
  requiredScopes: ApiScope[] = [],
  clientIp?: string,
): Promise<ApiKeyValidationResult> => {
  const parsed = parseApiKey(apiKey)
  if (!parsed) {
    return { valid: false, reason: 'malformed' }
  }

  const match = await findMatchingRecord(apiKey)
  if (!match) {
    return { valid: false, reason: 'invalid' }
  }

  const { record } = match

  if (record.revokedAt) {
    return { valid: false, reason: 'revoked' }
  }

  if (record.expiresAt && new Date(record.expiresAt) <= new Date(utcNow())) {
    return { valid: false, reason: 'expired' }
  }

  const normalizedRequiredScopes = normalizeScopes(requiredScopes)
  const missingScope = normalizedRequiredScopes.find((scope) => !record.scopes.includes(scope))
  if (missingScope) {
    return { valid: false, reason: 'forbidden' }
  }

  recordApiKeyUsage(record.id, clientIp || 'unknown')

  return {
    valid: true,
    context: {
      apiKeyId: record.id,
      userId: record.userId,
      orgId: record.orgId,
      scopes: [...record.scopes],
      label: record.label,
    },
    ...(match.usingPreviousSecret ? { usingPreviousSecret: true } : {}),
  }
}

export const resetApiKeysTable = async (): Promise<void> => {
  await getRepository().reset()
}

/**
 * Null out previous_key_hash and previous_valid_until for rows whose grace
 * window has expired. This is idempotent: calling it multiple times with the
 * same `now` value produces the same result. Returns the number of rows cleared.
 */
export const cleanupExpiredRotationGrace = async (batchSize = 1000): Promise<number> => {
  return getRepository().clearExpiredPrevious(utcNow(), batchSize)
}

export const setApiKeyRepositoryForTests = (repository: ApiKeyRepository | null): void => {
  repositoryOverride = repository
}

export { redactApiKeyForLogs }
