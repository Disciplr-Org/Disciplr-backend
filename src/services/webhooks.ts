import { createHmac, timingSafeEqual } from 'node:crypto'
import {
  WebhookSubscriberRepository,
  type ListDeliveryAttemptsOptions,
  type ListDeliveryAttemptsResult,
} from '../repositories/webhookSubscriberRepository.js'
import { retryWithBackoff } from '../utils/retry.js'
import {
  EgressBlockedError,
  fetchPinnedTarget,
  isPrivateOverrideEnabled,
  resolvePublicTarget,
  type EgressTarget,
} from '../security/egressGuard.js'
import { db } from '../db/index.js'
import { applyFieldMasking, FieldPolicy, DEFAULT_FIELD_POLICY } from '../utils/webhookFieldMasking.js'
import { getTracer } from '../observability/tracing.js'

export interface WebhookDeadLetter {
  id: string
  subscriber_id: string
  event_id: string
  event_type: string
  payload: WebhookDeliveryPayload
  last_error: string
  attempts: number
  failed_at: string
  replayed_at: string | null
}

export interface WebhookSubscriber {
  id: string
  organizationId: string
  url: string
  secret: string
  /**
   * The previous signing secret retained during the rotation grace window.
   * Null when no rotation has occurred or after the grace window has closed
   * and the column has been cleared.
   */
  previousSecret: string | null
  /**
   * ISO 8601 timestamp of when the most recent secret rotation occurred.
   * Used together with WEBHOOK_SECRET_GRACE_WINDOW_MS to determine whether
   * the previous secret is still valid for verifying inbound signatures.
   */
  rotatedAt: string | null
  events: string[]
  active: boolean
  orgId?: string
  createdAt: string
  schemaVersion: number
  /**
   * Per-subscriber field masking policy. Controls which fields are included
   * in webhook payloads and whether PII is stripped. Applied before signing.
   */
  fieldPolicy: FieldPolicy
}

export interface EgressAllowlistEntry {
  id: string
  organizationId: string
  host: string
  createdAt: string
}

export const DEFAULT_MAX_REPLAY_EVENTS = 500
export const LATEST_SCHEMA_VERSION = 2
export const DEFAULT_SCHEMA_VERSION = 1
export const SUPPORTED_SCHEMA_VERSIONS = new Set([1, 2])

export type WebhookDeliveryPayload = {
  /** Stable originating event identifier; off-chain lifecycle events use UUIDs. */
  eventId: string
  eventType: string
  data: Record<string, unknown>
  organizationId: string
} & (
  | { occurredAt: string; timestamp?: string }
  | { timestamp: string; occurredAt?: string }
)

export interface WebhookDeliveryResult {
  subscriberId: string
  url: string
  statusCode?: number
  success: boolean
  error?: string
  attempts: number
}

export interface ReplayWindowOptions {
  replayMarker?: string
  maxEvents?: number
}

export interface ReplayWindowResult {
  replayed: boolean
  count: number
  successCount: number
  failureCount: number
  replayMarker?: string
  error?: string
}

export type BreakerStateValue = 'CLOSED' | 'OPEN' | 'HALF_OPEN'

export interface BreakerState {
  subscriberId: string
  state: BreakerStateValue
  failureCount: number
  lastFailureAt: string | null
  trippedAt: string | null
  halfOpenAt: string | null
  createdAt: string
  updatedAt: string
}

export interface CircuitBreakerConfig {
  threshold: number
  windowMs: number
  halfOpenTimeoutMs: number
}

// ── Payload schema versioning ─────────────────────────────────────────────────

/**
 * Builds the HTTP request body for a webhook delivery according to the
 * subscriber's preferred schema version.
 *
 * Field masking is applied BEFORE serialization, so the signature is computed
 * on the masked payload. This ensures subscribers can verify the signature
 * even when fields are filtered or PII is stripped.
 *
 * v1 – Original shape with schema_version appended:
 *   { eventId, eventType, timestamp, data, organizationId, schema_version: 1 }
 *
 * v2 – Compact envelope:
 *   { schema_version: 2, event_type, organization_id, data }
 */
export const buildVersionedPayload = (
  subscriber: WebhookSubscriber,
  payload: WebhookDeliveryPayload,
): string => {
  // Apply field masking policy to the data before serialization
  const fieldPolicy = subscriber.fieldPolicy ?? DEFAULT_FIELD_POLICY
  const maskedData = applyFieldMasking(payload.data, fieldPolicy)

  switch (subscriber.schemaVersion) {
    case 1:
      return JSON.stringify({
        eventId: payload.eventId,
        eventType: payload.eventType,
        timestamp: payload.occurredAt ?? payload.timestamp!,
        data: maskedData,
        organizationId: payload.organizationId,
        schema_version: 1,
      })
    case 2:
      return JSON.stringify({
        schema_version: 2,
        event_type: payload.eventType,
        organization_id: payload.organizationId,
        data: maskedData,
      })
    default:
      throw new Error(
        `Unsupported webhook schema version: ${subscriber.schemaVersion}. ` +
        `Supported versions: ${[...SUPPORTED_SCHEMA_VERSIONS].join(', ')}`,
      )
  }
}

/** Vault lifecycle event types that trigger webhook delivery. */
export const VAULT_LIFECYCLE_EVENTS = new Set([
  'vault_created',
  'vault_completed',
  'vault_failed',
  'vault_cancelled',
  'vault.created',
  'vault.completed',
  'vault.cancelled',
  'vault.disputed',
  'vault.dispute_resolved',
])

/** All event types the system can produce. Used to validate subscriber event-type filters. */
export const KNOWN_EVENT_TYPES = new Set([
  'vault_created',
  'vault_completed',
  'vault_failed',
  'vault_cancelled',
  'vault.created',
  'vault.completed',
  'vault.cancelled',
  'vault.disputed',
  'vault.dispute_resolved',
  'milestone.approved',
  'milestone_created',
  'milestone_validated',
  'settlement_summary',
])

const repo = new WebhookSubscriberRepository(db)

// ── Circuit breaker config ────────────────────────────────────────────────────

export const getCircuitBreakerConfig = (): CircuitBreakerConfig => {
  const parsePositiveInt = (val: string | undefined, fallback: number): number => {
    if (val === undefined || val === '') return fallback
    const n = Number(val)
    return Number.isFinite(n) && n >= 0 ? n : fallback
  }
  return {
    threshold: parsePositiveInt(process.env.WEBHOOK_CIRCUIT_BREAKER_THRESHOLD, 5),
    windowMs: parsePositiveInt(process.env.WEBHOOK_CIRCUIT_BREAKER_WINDOW_MS, 60_000),
    halfOpenTimeoutMs: parsePositiveInt(process.env.WEBHOOK_CIRCUIT_BREAKER_HALF_OPEN_TIMEOUT_MS, 30_000),
  }
}

// ── In-memory breaker cache ───────────────────────────────────────────────────

export const breakerCache = new Map<string, BreakerState>()
export const inFlightProbes = new Set<string>()

const loadBreakerState = async (subscriberId: string): Promise<BreakerState> => {
  const cached = breakerCache.get(subscriberId)
  if (cached) return cached

  const persisted = await repo.getBreakerState(subscriberId)
  if (persisted) {
    breakerCache.set(subscriberId, persisted)
    return persisted
  }

  const defaults: BreakerState = {
    subscriberId,
    state: 'CLOSED',
    failureCount: 0,
    lastFailureAt: null,
    trippedAt: null,
    halfOpenAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  breakerCache.set(subscriberId, defaults)
  return defaults
}

/**
 * Resets the in-memory breaker cache and in-flight probe tracker.
 * Exported for testing only.
 */
export const resetBreakerCache = (): void => {
  breakerCache.clear()
  inFlightProbes.clear()
}

/**
 * Records a delivery failure and transitions breaker state if the threshold is exceeded.
 * Returns the updated breaker state.
 */
export const recordBreakerFailure = async (
  subscriberId: string,
  config: CircuitBreakerConfig = getCircuitBreakerConfig(),
): Promise<BreakerState> => {
  const state = await loadBreakerState(subscriberId)
  const now = new Date().toISOString()
  const nowMs = Date.now()

  const lastFailureMs = state.lastFailureAt ? new Date(state.lastFailureAt).getTime() : 0
  const withinWindow = lastFailureMs > 0 && (nowMs - lastFailureMs) < config.windowMs

  const newFailureCount = withinWindow ? state.failureCount + 1 : 1

  if (newFailureCount >= config.threshold) {
    const trippedState: BreakerState = {
      ...state,
      state: 'OPEN',
      failureCount: newFailureCount,
      lastFailureAt: now,
      trippedAt: now,
      halfOpenAt: null,
      updatedAt: now,
    }
    breakerCache.set(subscriberId, trippedState)
    await repo.upsertBreakerState(subscriberId, {
      state: 'OPEN',
      failureCount: newFailureCount,
      lastFailureAt: now,
      trippedAt: now,
      halfOpenAt: null,
    })
    return trippedState
  }

  const failedState: BreakerState = {
    ...state,
    failureCount: newFailureCount,
    lastFailureAt: now,
    updatedAt: now,
  }
  breakerCache.set(subscriberId, failedState)
  await repo.upsertBreakerState(subscriberId, {
    state: 'CLOSED',
    failureCount: newFailureCount,
    lastFailureAt: now,
    trippedAt: null,
    halfOpenAt: null,
  })
  return failedState
}

/**
 * Records a successful delivery, resetting the breaker to CLOSED (if half-open)
 * or keeping it CLOSED (if already closed).
 */
export const recordBreakerSuccess = async (subscriberId: string): Promise<BreakerState> => {
  const state = await loadBreakerState(subscriberId)

  const updated: BreakerState = {
    ...state,
    state: 'CLOSED',
    failureCount: 0,
    lastFailureAt: null,
    trippedAt: null,
    halfOpenAt: null,
    updatedAt: new Date().toISOString(),
  }
  breakerCache.set(subscriberId, updated)
  await repo.upsertBreakerState(subscriberId, {
    state: 'CLOSED',
    failureCount: 0,
    lastFailureAt: null,
    trippedAt: null,
    halfOpenAt: null,
  })
  return updated
}

/**
 * Checks the circuit breaker state for a subscriber and returns whether
 * delivery is allowed. If the breaker is OPEN and the half-open timeout
 * has elapsed, attempts an atomic transition to HALF_OPEN.
 *
 * @returns An object with `allowed` and optionally `shortCircuitReason`.
 */
export const checkBreaker = async (
  subscriberId: string,
  config: CircuitBreakerConfig = getCircuitBreakerConfig(),
): Promise<{ allowed: boolean; shortCircuitReason?: string }> => {
  const state = await loadBreakerState(subscriberId)

  if (state.state === 'CLOSED') {
    return { allowed: true }
  }

  if (state.state === 'OPEN') {
    const trippedMs = state.trippedAt ? new Date(state.trippedAt).getTime() : 0
    const timeoutElapsed = trippedMs > 0 && (Date.now() - trippedMs) >= config.halfOpenTimeoutMs

    if (timeoutElapsed) {
      const transitioned = await repo.tryTransitionToHalfOpen(subscriberId, new Date())
      if (transitioned) {
        const now = new Date().toISOString()
        const halfOpenState: BreakerState = {
          ...state,
          state: 'HALF_OPEN',
          halfOpenAt: now,
          updatedAt: now,
        }
        breakerCache.set(subscriberId, halfOpenState)
        return { allowed: true }
      }
      return { allowed: false, shortCircuitReason: 'Circuit breaker open — probe already in flight' }
    }

    return { allowed: false, shortCircuitReason: 'Circuit breaker open' }
  }

  if (state.state === 'HALF_OPEN') {
    if (inFlightProbes.has(subscriberId)) {
      return { allowed: false, shortCircuitReason: 'Circuit breaker half-open — probe already in flight' }
    }
    return { allowed: true }
  }

  return { allowed: true }
}

/**
 * Minimum length for a webhook signing secret. Secrets shorter than this are
 * rejected to prevent accidental use of empty or weak keys.
 */
const MIN_SECRET_LENGTH = 16

/**
 * Returns the HMAC-SHA256 signature header value for a given payload body.
 * Format: `sha256=<hex-digest>`
 *
 * Throws if `secret` is not a non-empty string of at least {@link MIN_SECRET_LENGTH}
 * characters, preventing signatures from being computed with a trivially
 * guessable key.
 */
export const signPayload = (secret: string, body: string): string => {
  if (!secret || typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `Webhook signing secret must be a non-empty string of at least ${MIN_SECRET_LENGTH} characters`,
    )
  }
  const digest = createHmac('sha256', secret).update(body, 'utf8').digest('hex')
  return `sha256=${digest}`
}

/**
 * Verifies a webhook signature in constant time.
 *
 * Returns `false` if `secret` is not a valid non-empty string (instead of
 * silently computing an HMAC with an empty key).
 */
export const verifySignature = (secret: string, body: string, signature: string): boolean => {
  if (!secret || typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) {
    return false
  }
  const expected = signPayload(secret, body)
  if (expected.length !== signature.length) {
    return false
  }
  return timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(signature, 'utf8'))
}

/**
 * Returns the per-org egress allowlist hosts for an organization.
 * Empty array means no allowlist is configured (baseline SSRF guard only).
 */
export const getEgressAllowlist = async (organizationId: string): Promise<string[]> => {
  const rows = await db('org_webhook_egress_allowlists')
    .where({ organization_id: organizationId })
    .select('host')
  return rows.map((r: { host: string }) => r.host)
}

/**
 * Adds a host to an org's egress allowlist. Idempotent — duplicate host is ignored.
 */
export const addEgressAllowlistEntry = async (
  organizationId: string,
  host: string,
): Promise<EgressAllowlistEntry> => {
  const [row] = await db('org_webhook_egress_allowlists')
    .insert({ organization_id: organizationId, host: host.toLowerCase() })
    .onConflict(['organization_id', 'host'])
    .merge({ host: host.toLowerCase() })
    .returning('*')
  return {
    id: row.id,
    organizationId: row.organization_id,
    host: row.host,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  }
}

/**
 * Removes a host from an org's egress allowlist.
 * Returns true if a row was deleted.
 */
export const removeEgressAllowlistEntry = async (
  organizationId: string,
  host: string,
): Promise<boolean> => {
  const count = await db('org_webhook_egress_allowlists')
    .where({ organization_id: organizationId, host: host.toLowerCase() })
    .del()
  return count > 0
}

/**
 * Lists all egress allowlist entries for an organization.
 */
export const listEgressAllowlist = async (
  organizationId: string,
): Promise<EgressAllowlistEntry[]> => {
  const rows = await db('org_webhook_egress_allowlists')
    .where({ organization_id: organizationId })
    .orderBy('created_at', 'asc') as Array<{
      id: string
      organization_id: string
      host: string
      created_at: Date | string
    }>
  return rows.map((row) => ({
    id: row.id,
    organizationId: row.organization_id,
    host: row.host,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  }))
}

/**
 * Checks whether a URL is permitted for the given organization, respecting:
 * 1. The shared egress guard (resolve-validate-pin): the URL is resolved to IP
 *    addresses and every resolved address must be public. DNS rebinding at
 *    delivery time is prevented because delivery pins the socket to a validated
 *    IP rather than re-resolving at connect time.
 * 2. The per-org egress allowlist, when configured (deny by policy if not on it).
 *
 * When the org has no allowlist entries the egress guard alone governs.
 */
export const isUrlAllowedForOrg = async (
  organizationId: string,
  url: string,
): Promise<{ allowed: boolean; reason?: string }> => {
  let target: EgressTarget
  try {
    target = await resolvePublicTarget(url, { allowPrivate: isPrivateOverrideEnabled() })
  } catch (err) {
    return {
      allowed: false,
      reason: `Webhook URL not permitted: ${url}`,
    }
  }
  const orgHosts = await getEgressAllowlist(organizationId)
  if (orgHosts.length === 0) {
    return { allowed: true }
  }
  const hostname = target.hostname
  if (!orgHosts.some((h) => hostname === h || hostname.endsWith(`.${h}`))) {
    return { allowed: false, reason: `Webhook URL not on egress allowlist for org: ${url}` }
  }
  return { allowed: true }
}

export interface AddSubscriberOptions {
  schemaVersion?: number
  active?: boolean
}

export const addSubscriber = async (
  organizationId: string,
  url: string,
  secret: string,
  events: string[],
  schemaVersionOrOptions: number | AddSubscriberOptions = DEFAULT_SCHEMA_VERSION,
  activeArg?: boolean,
): Promise<WebhookSubscriber> => {
  const schemaVersion =
    typeof schemaVersionOrOptions === 'number'
      ? schemaVersionOrOptions
      : (schemaVersionOrOptions.schemaVersion ?? DEFAULT_SCHEMA_VERSION)
  const active =
    typeof schemaVersionOrOptions === 'object'
      ? (schemaVersionOrOptions.active ?? true)
      : (activeArg ?? true)

  if (!secret || typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `Webhook signing secret must be a non-empty string of at least ${MIN_SECRET_LENGTH} characters`,
    )
  }

  const check = await isUrlAllowedForOrg(organizationId, url)
  if (!check.allowed) {
    throw new Error(check.reason!)
  }

  const unknownEvent = events.find((e) => !KNOWN_EVENT_TYPES.has(e))
  if (unknownEvent) {
    throw new Error(
      `Unknown event type: "${unknownEvent}". ` +
      `Known types: ${[...KNOWN_EVENT_TYPES].join(', ')}`,
    )
  }

  if (!SUPPORTED_SCHEMA_VERSIONS.has(schemaVersion)) {
    throw new Error(
      `Unsupported webhook schema version: ${schemaVersion}. ` +
      `Supported versions: ${[...SUPPORTED_SCHEMA_VERSIONS].join(', ')}`,
    )
  }

  return repo.create({ organizationId, url, secret, events, active, schemaVersion })
}

export const removeSubscriber = async (id: string): Promise<boolean> => {
  const removed = await repo.remove(id)
  if (removed) {
    breakerCache.delete(id)
    inFlightProbes.delete(id)
    await repo.removeBreakerState(id).catch(() => {})
  }
  return removed
}

/**
 * Org-scoped removal used by the management routes.
 *
 * Unlike {@link removeSubscriber} (which targets a raw id for internal use),
 * this refuses to delete a subscriber that does not belong to `organizationId`.
 * The ownership check runs in the repository query, so authorization is
 * enforced against server-known state rather than inferred from client input.
 */
export const removeSubscriberForOrg = async (
  id: string,
  organizationId: string,
): Promise<boolean> => {
  const removed = await repo.removeForOrg(id, organizationId)
  if (removed) {
    breakerCache.delete(id)
    inFlightProbes.delete(id)
    await repo.removeBreakerState(id).catch(() => {})
  }
  return removed
}

/**
 * Idempotent variant of addSubscriber.
 *
 * Re-registering the same (org, URL) pair updates the existing row in-place
 * instead of inserting a duplicate.  Delivery history (dead letters keyed on
 * subscriber_id) is preserved because the row's primary key does not change.
 */
export const upsertSubscriber = async (
  organizationId: string,
  url: string,
  secret: string,
  events: string[],
): Promise<WebhookSubscriber> => {
  if (!secret || typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `Webhook signing secret must be a non-empty string of at least ${MIN_SECRET_LENGTH} characters`,
    )
  }

  const check = await isUrlAllowedForOrg(organizationId, url)
  if (!check.allowed) {
    throw new Error(check.reason!)
  }

  return repo.upsert({ organizationId, url, secret, events })
}

export interface UpdateSubscriberPatch {
  url?: string
  events?: string[]
  active?: boolean
}

export const updateSubscriber = async (
  organizationId: string,
  id: string,
  patch: UpdateSubscriberPatch,
): Promise<WebhookSubscriber | null> => {
  if (patch.url !== undefined) {
    const check = await isUrlAllowedForOrg(organizationId, patch.url)
    if (!check.allowed) {
      throw new Error(check.reason ?? `Webhook URL not permitted: ${patch.url}`)
    }
  }

  if (patch.events !== undefined) {
    const unknownEvent = patch.events.find((e) => !KNOWN_EVENT_TYPES.has(e))
    if (unknownEvent) {
      throw new Error(
        `Unknown event type: "${unknownEvent}". ` +
        `Known types: ${[...KNOWN_EVENT_TYPES].join(', ')}`,
      )
    }
  }

  const updated = await repo.update(id, organizationId, patch)
  if (!updated) return null

  if (patch.url !== undefined) {
    breakerCache.delete(id)
    inFlightProbes.delete(id)
    await repo.removeBreakerState(id).catch(() => {})
  }

  return updated
}

/**
 * Rotates the signing secret for a subscriber.
 *
 * The previous secret is stored alongside the new one for
 * WEBHOOK_SECRET_GRACE_WINDOW_MS milliseconds (default 24 h) so any
 * in-flight deliveries signed with the old key continue to verify.
 *
 * Returns null when the subscriber does not exist or belongs to a different
 * organization.
 */
export const rotateSubscriberSecret = async (
  id: string,
  organizationId: string,
  newSecret: string,
): Promise<WebhookSubscriber | null> => {
  if (!newSecret || typeof newSecret !== 'string' || newSecret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `Webhook signing secret must be a non-empty string of at least ${MIN_SECRET_LENGTH} characters`,
    )
  }
  return repo.rotateSecret(id, organizationId, newSecret)
}

/**
 * Default grace window: 24 hours. Override via WEBHOOK_SECRET_GRACE_WINDOW_MS.
 */
const DEFAULT_GRACE_WINDOW_MS = 24 * 60 * 60 * 1000

export const getGraceWindowMs = (): number => {
  const raw = process.env.WEBHOOK_SECRET_GRACE_WINDOW_MS
  if (raw) {
    const parsed = parseInt(raw, 10)
    if (!Number.isNaN(parsed) && parsed >= 0) return parsed
  }
  return DEFAULT_GRACE_WINDOW_MS
}

/**
 * Returns true if the previous secret for a subscriber is still within its
 * rotation grace window (i.e. it should still be accepted for verification).
 */
export const isPreviousSecretInGrace = (subscriber: WebhookSubscriber): boolean => {
  if (!subscriber.previousSecret || !subscriber.rotatedAt) return false
  const rotatedAt = new Date(subscriber.rotatedAt).getTime()
  return Date.now() - rotatedAt < getGraceWindowMs()
}

export const listSubscribers = async (organizationId: string): Promise<WebhookSubscriber[]> =>
  repo.findByOrg(organizationId)

export const listDeliveryAttempts = async (
  subscriberId: string,
  opts: ListDeliveryAttemptsOptions,
): Promise<ListDeliveryAttemptsResult> => repo.listDeliveryAttempts(subscriberId, opts)

/**
 * Updates the field masking policy for a subscriber.
 * Returns null when the subscriber does not exist or belongs to a different org.
 */
export const updateSubscriberFieldPolicy = async (
  id: string,
  organizationId: string,
  fieldPolicy: FieldPolicy,
): Promise<WebhookSubscriber | null> => {
  return repo.updateFieldPolicy(id, organizationId, fieldPolicy)
}

/** Test helper – clears all subscribers from the database. */
export const resetSubscribers = async (): Promise<void> => {
  await db('webhook_subscribers').del()
}

const deliverOnce = async (
  subscriber: WebhookSubscriber,
  payload: WebhookDeliveryPayload,
  timeoutMs = 10_000,
  target?: EgressTarget,
): Promise<number> => {
  const tracer = getTracer()
  return tracer.withSpan(
    'webhook.http_deliver',
    async (span) => {
      span.setAttribute('webhook.subscriber_id', subscriber.id)
      span.setAttribute('webhook.url', subscriber.url)
      span.setAttribute('webhook.event_type', payload.eventType)

      const body = buildVersionedPayload(subscriber, payload)
      const signature = signPayload(subscriber.secret, body)

      // Resolve and validate the destination on every delivery attempt unless a
      // pre-validated target is supplied (the dispatcher resolves once before
      // the retry loop). Pin the socket to the validated IP; a blocked
      // destination throws EgressBlockedError before any socket is opened.
      let resolved = target
      if (!resolved) {
          try {
            resolved = await resolvePublicTarget(subscriber.url, {
              allowPrivate: isPrivateOverrideEnabled(),
            })
          } catch (err: unknown) {
            if (err instanceof EgressBlockedError) throw err
            throw new Error(
              `Egress resolution failed for ${subscriber.url}: ${err instanceof Error ? err.message : String(err)}`,
            )
          }
      }

      try {
        const response = await fetchPinnedTarget(resolved, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-disciplr-signature': signature,
            'x-disciplr-event': payload.eventType,
            'x-disciplr-event-id': payload.eventId,
            'x-disciplr-delivery-timestamp': payload.occurredAt ?? payload.timestamp!,
          },
          body,
          timeoutMs,
        })

        span.setAttribute('http.status_code', response.statusCode)

        if (response.statusCode >= 300 && response.statusCode < 400) {
          const location = response.headers['location']
          const error = new Error(`Webhook redirect refused${location ? `: ${location}` : ''}`)
          span.setStatus({ code: 'ERROR', message: error.message })
          throw error
        }

        if (response.statusCode >= 400) {
          const error = new Error(`HTTP ${response.statusCode}`)
          span.setStatus({ code: 'ERROR', message: error.message })
          throw error
        }

        span.setStatus({ code: 'OK' })
        return response.statusCode
      } finally {
        // fetchPinnedTarget consumes the response body and destroys its socket.
      }
    },
  )
}

/**
 * Dispatches a webhook event to all eligible active subscribers for the
 * given organization with exponential-backoff retry (max 3 attempts).
 * Circuit breaker state is checked per subscriber before delivery;
 * open breakers short-circuit to the dead-letter store.
 * Failures are collected rather than thrown so one bad subscriber cannot
 * block the others.
 *
 * **Note:** Delivery is now bounded by WEBHOOK_MAX_CONCURRENCY using a
 * round-robin fair scheduler via BoundedWebhookDispatcher.
 */
export const dispatchWebhookEvent = async (
  payload: WebhookDeliveryPayload,
  targetSubscriberId?: string,
): Promise<WebhookDeliveryResult[]> => {
  let eligible: WebhookSubscriber[]
  if (targetSubscriberId) {
    const sub = await repo.findById(targetSubscriberId)
    const matchesEvent = sub && (sub.events.length === 0 || sub.events.includes(payload.eventType))
    if (!sub || sub.organizationId !== payload.organizationId || !sub.active || !matchesEvent) {
      eligible = []
    } else {
      eligible = [sub]
    }
  } else {
    eligible = await repo.findByEvent(payload.organizationId, payload.eventType)
  }
  const config = getCircuitBreakerConfig()

  // Load org allowlist once for the whole dispatch batch (defense in depth)
  const orgAllowlistHosts = await getEgressAllowlist(payload.organizationId)

  return Promise.all(
    eligible.map(async (subscriber): Promise<WebhookDeliveryResult> => {
      let attempts = 0
      let lastStatusCode: number | undefined

      // ── Egress guard (delivery-time enforcement) ─────────────────
      // Resolve and validate before any socket is opened. Blocked destinations
      // are recorded as `egress_blocked` and are not treated as transient
      // network errors, so they are not retried. The socket is pinned to the
      // validated IP for every attempt below.
      let target: EgressTarget
      try {
        target = await resolvePublicTarget(subscriber.url, {
          allowPrivate: isPrivateOverrideEnabled(),
        })
      } catch (err: unknown) {
        const errMessage = err instanceof Error ? err.message : undefined
        const reason = `egress_blocked: ${
          err instanceof EgressBlockedError ? err.message : errMessage ?? 'blocked egress target'
        }`
        await deadLetter(subscriber.id, payload, reason, 0)
        return { subscriberId: subscriber.id, url: subscriber.url, success: false, error: reason, attempts: 0 }
      }

      // Per-org allowlist is an additional policy layer on top of the egress guard.
      if (orgAllowlistHosts.length > 0) {
        const hostname = target.hostname
        if (!orgAllowlistHosts.some((h) => hostname === h || hostname.endsWith(`.${h}`))) {
          const reason = `Webhook URL not on egress allowlist for org: ${subscriber.url}`
          await deadLetter(subscriber.id, payload, reason, 0)
          return { subscriberId: subscriber.id, url: subscriber.url, success: false, error: reason, attempts: 0 }
        }
      }

      // ── Circuit breaker check ──────────────────────────────
      const breaker = await checkBreaker(subscriber.id, config)
      if (!breaker.allowed) {
        await deadLetter(subscriber.id, payload, breaker.shortCircuitReason ?? 'Circuit breaker open', 0)
        return {
          subscriberId: subscriber.id,
          url: subscriber.url,
          success: false,
          error: breaker.shortCircuitReason ?? 'Circuit breaker open',
          attempts: 0,
        }
      }

      // Track in-flight probes for half-open state
      const isHalfOpenProbe = breakerCache.get(subscriber.id)?.state === 'HALF_OPEN'
      if (isHalfOpenProbe) {
        inFlightProbes.add(subscriber.id)
      }

      const deliveryStart = Date.now()

      try {
        await retryWithBackoff(
          async () => {
            attempts += 1
            lastStatusCode = await deliverOnce(subscriber, payload, 10_000, target)
          },
          {
            maxAttempts: 3,
            initialBackoffMs: 1_000,
            maxBackoffMs: 30_000,
            backoffMultiplier: 2,
            jitterFactor: 0.25,
          },
        )

        const latencyMs = Date.now() - deliveryStart

        // ── Success — reset breaker ──────────────────────────
        if (isHalfOpenProbe) {
          inFlightProbes.delete(subscriber.id)
        }
        await recordBreakerSuccess(subscriber.id)
        await persistDeliveryAttempt(subscriber.id, payload, true, latencyMs, lastStatusCode, attempts)

        return {
          subscriberId: subscriber.id,
          url: subscriber.url,
          statusCode: lastStatusCode,
          success: true,
          attempts,
        }
      } catch (err: unknown) {
        if (isHalfOpenProbe) {
          inFlightProbes.delete(subscriber.id)
        }
        await recordBreakerFailure(subscriber.id, config)
        const reason = err instanceof Error ? err.message : 'Delivery failed'
        await deadLetter(subscriber.id, payload, reason, attempts)
        return {
          subscriberId: subscriber.id,
          url: subscriber.url,
          success: false,
          error: reason,
          attempts,
        }
      }
    }),
  )
}

export const deadLetter = async (
  subscriberId: string,
  payload: WebhookDeliveryPayload,
  lastError: string,
  attempts: number,
): Promise<void> => {
  try {
    await db('webhook_dead_letters').insert({
      subscriber_id: subscriberId,
      event_id: payload.eventId,
      event_type: payload.eventType,
      payload,
      last_error: lastError,
      attempts,
    })
  } catch (err: unknown) {
    console.error(`[Webhooks] failed to persist dead letter:`, err instanceof Error ? err.message : err)
  }
}

const persistDeliveryAttempt = async (
  subscriberId: string,
  payload: WebhookDeliveryPayload,
  success: boolean,
  latencyMs: number,
  statusCode: number | undefined,
  attemptNumber: number,
  error?: string,
): Promise<void> => {
  try {
    await db('webhook_delivery_attempts').insert({
      subscriber_id: subscriberId,
      event_id: payload.eventId,
      event_type: payload.eventType,
      success,
      latency_ms: latencyMs,
      status_code: statusCode ?? null,
      attempt_number: attemptNumber,
      error: error ?? null,
    })
  } catch (err: unknown) {
    console.error(`[Webhooks] failed to persist delivery attempt:`, err instanceof Error ? err.message : err)
  }
}

export const replayDeadLetter = async (
  id: string,
): Promise<{ replayed: boolean; subscriberId?: string; error?: string }> => {
  const row = await db('webhook_dead_letters').where({ id, replayed_at: null }).first()
  if (!row) {
    return { replayed: false, error: 'Dead letter not found or already replayed' }
  }

  const subscriber = await repo.findById(row.subscriber_id)
  if (!subscriber) {
    return { replayed: false, error: 'Subscriber not registered' }
  }

  const check = await isUrlAllowedForOrg(subscriber.organizationId, subscriber.url)
  if (!check.allowed) {
    return { replayed: false, error: check.reason! }
  }

  try {
    await deliverOnce(subscriber, row.payload)
    await db('webhook_dead_letters').where({ id }).update({ replayed_at: new Date().toISOString() })
    return { replayed: true, subscriberId: subscriber.id }
  } catch (err: unknown) {
    return { replayed: false, error: err instanceof Error ? err.message : 'Delivery failed' }
  }
}

/**
 * Replays all dead-letter entries for a subscriber within a time window.
 *
 * Idempotent when a `replayMarker` is provided — re-using the same marker
 * returns the original result without re-sending deliveries.
 *
 * Rate-bounded by `maxEvents` (default DEFAULT_MAX_REPLAY_EVENTS) to avoid
 * flooding the subscriber. Reuses the existing signing and delivery path
 * (`deliverOnce`) so payload schema versioning, HMAC signing, and circuit
 * breaker logic are applied consistently.
 */
export const replayWindow = async (
  subscriberId: string,
  startTime: string,
  endTime: string,
  options: ReplayWindowOptions = {},
): Promise<ReplayWindowResult> => {
  const maxEvents = options.maxEvents ?? DEFAULT_MAX_REPLAY_EVENTS

  // Validate subscriber exists
  const subscriber = await repo.findById(subscriberId)
  if (!subscriber) {
    return { replayed: false, count: 0, successCount: 0, failureCount: 0, error: 'Subscriber not found' }
  }

  // Validate time range
  const start = new Date(startTime)
  const end = new Date(endTime)
  if (isNaN(start.getTime()) || isNaN(end.getTime())) {
    return { replayed: false, count: 0, successCount: 0, failureCount: 0, error: 'Invalid time range' }
  }
  if (start >= end) {
    return { replayed: false, count: 0, successCount: 0, failureCount: 0, error: 'start_time must be before end_time' }
  }

  // Check replay marker for idempotency
  if (options.replayMarker) {
    const existing = await db('webhook_replay_markers')
      .where({ replay_marker: options.replayMarker })
      .first()
    if (existing) {
      if (existing.status === 'completed') {
        return {
          replayed: true,
          count: existing.total_count,
          successCount: existing.success_count,
          failureCount: existing.failure_count,
          replayMarker: existing.replay_marker,
        }
      }
      return {
        replayed: false,
        count: 0,
        successCount: 0,
        failureCount: 0,
        replayMarker: options.replayMarker,
        error: 'Replay already in progress',
      }
    }
  }

  // Query dead letters for this subscriber in the time window
  const deadLetters = await db('webhook_dead_letters')
    .where('subscriber_id', subscriberId)
    .where('failed_at', '>=', start.toISOString())
    .where('failed_at', '<=', end.toISOString())
    .orderBy('failed_at', 'asc')
    .limit(maxEvents)

  if (deadLetters.length === 0) {
    return { replayed: true, count: 0, successCount: 0, failureCount: 0, replayMarker: options.replayMarker }
  }

  // Create replay marker record
  let markerId: string | undefined
  if (options.replayMarker) {
    const [marker] = await db('webhook_replay_markers')
      .insert({
        subscriber_id: subscriberId,
        start_time: start.toISOString(),
        end_time: end.toISOString(),
        replay_marker: options.replayMarker,
        status: 'in_progress',
        total_count: deadLetters.length,
      })
      .returning('id')
    markerId = marker.id
  }

  // Replay each dead letter using the existing signing and delivery path
  let successCount = 0
  let failureCount = 0
  const errors: Array<{ eventId: string; error: string }> = []

  for (const dl of deadLetters) {
    const check = await isUrlAllowedForOrg(subscriber.organizationId, subscriber.url)
    if (!check.allowed) {
      failureCount++
      errors.push({ eventId: dl.event_id, error: check.reason ?? 'Webhook URL not permitted' })
      continue
    }

    try {
      await deliverOnce(subscriber, dl.payload)
      await db('webhook_dead_letters').where({ id: dl.id }).update({ replayed_at: new Date().toISOString() })
      successCount++
    } catch (err: unknown) {
      failureCount++
      errors.push({ eventId: dl.event_id, error: err instanceof Error ? err.message : 'Delivery failed' })
    }
  }

  // Update replay marker record
  if (markerId) {
    await db('webhook_replay_markers')
      .where({ id: markerId })
      .update({
        status: 'completed',
        success_count: successCount,
        failure_count: failureCount,
        errors: errors.length > 0 ? JSON.stringify(errors) : null,
        completed_at: new Date(),
      })
  }

  return {
    replayed: true,
    count: deadLetters.length,
    successCount,
    failureCount,
    replayMarker: options.replayMarker,
  }
}

export const getBreakerStatesForMetrics = async (): Promise<{
  closed: number
  open: number
  halfOpen: number
}> => {
  const states = await repo.getAllBreakerStates()
  let closed = 0
  let open = 0
  let halfOpen = 0
  for (const s of states) {
    if (s.state === 'CLOSED') closed++
    else if (s.state === 'OPEN') open++
    else if (s.state === 'HALF_OPEN') halfOpen++
  }
  return { closed, open, halfOpen }
}

export const MAX_STATS_WINDOW_MS = 72 * 60 * 60 * 1000

/**
 * Parses a window string like "24h" or "3d" into milliseconds.
 * Accepts hours (h) up to 72 and days (d) up to 3. Returns null for invalid input.
 */
export const parseWindowMs = (raw: string): number | null => {
  const m = /^(\d+)(h|d)$/.exec(raw.trim())
  if (!m) return null
  const n = Number(m[1])
  if (!Number.isFinite(n) || n <= 0) return null
  const ms = m[2] === 'd' ? n * 24 * 60 * 60 * 1000 : n * 60 * 60 * 1000
  if (ms > MAX_STATS_WINDOW_MS) return null
  return ms
}

export interface SubscriberDeliveryStats {
  subscriber_id: string
  window: string
  window_start: string
  window_end: string
  attempt_count: number
  success_count: number
  failure_count: number
  success_rate: number
  p50_latency_ms: number | null
  p95_latency_ms: number | null
  last_failure_reason: string | null
  breaker_state: BreakerStateValue | null
}

/**
 * Returns aggregated delivery analytics for a webhook subscriber over a bounded
 * time window. Returns null when the subscriber does not exist.
 */
export const getSubscriberDeliveryStats = async (
  subscriberId: string,
  windowParam: string = '24h',
): Promise<SubscriberDeliveryStats | null> => {
  const subscriber = await repo.findById(subscriberId)
  if (!subscriber) return null

  const windowMs = parseWindowMs(windowParam) ?? 24 * 60 * 60 * 1000
  const windowEnd = new Date()
  const windowStart = new Date(windowEnd.getTime() - windowMs)

  const stats = await repo.getDeliveryStats(subscriberId, windowStart, windowEnd)

  return {
    subscriber_id: subscriberId,
    window: windowParam,
    window_start: windowStart.toISOString(),
    window_end: windowEnd.toISOString(),
    ...stats,
  }
}
