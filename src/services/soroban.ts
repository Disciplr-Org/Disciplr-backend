import type {
  CreateVaultInput,
  PersistedVault,
  StakeInput,
  StakeResponse,
  StakeWithMemoInput,
  StakeWithMemoResponse,
  VaultCreateResponse,
} from '../types/vaults.js'
import { MemoTooLongError } from '../types/vaults.js'
import { retryWithBackoff, sleep, type RetryConfig } from '../utils/retry.js'
import { StrKey, type xdr as StellarXdr } from '@stellar/stellar-sdk'
import { AppError, SorobanTimeoutError } from '../middleware/errorHandler.js'
import { getTracer } from '../observability/tracing.js'
import { runInSubmitLane } from './sorobanSubmitLane.js'
import { recordSorobanTransaction } from '../observability/sorobanMetrics.js'

export function normalizeToClassicAddress(address: string): string {
  try {
    if (StrKey.isValidMed25519PublicKey(address)) {
      const decoded = StrKey.decodeMed25519PublicKey(address)
      return StrKey.encodeEd25519PublicKey(decoded.slice(0, 32))
    }
  } catch {
    // ignore
  }
  return address
}

const DEFAULT_CONTRACT_ID = 'CONTRACT_ID_NOT_CONFIGURED'
const DEFAULT_SOURCE_ACCOUNT = 'SOURCE_ACCOUNT_NOT_CONFIGURED'
const DEFAULT_SUBMIT_POLL_INTERVAL_MS = 1000
const DEFAULT_SUBMIT_POLL_MAX_ATTEMPTS = 30
const DEFAULT_RPC_TIMEOUT_MS = 30_000
const DEFAULT_SUBMIT_RETRY_MAX_ATTEMPTS = 3
const DEFAULT_SUBMIT_RETRY_BACKOFF_MS = 100
const DEFAULT_SUBMIT_RETRY_MAX_BACKOFF_MS = 5_000
const DEFAULT_SUBMIT_RETRY_BACKOFF_MULTIPLIER = 2
const DEFAULT_SUBMIT_RETRY_JITTER_FACTOR = 0.5

export const MEMO_MAX_BYTES = 28

// ─── RPC pool constants ──────────────────────────────────────────────────────
const DEFAULT_RPC_FAILURE_THRESHOLD = 3
const DEFAULT_RPC_PROBE_INTERVAL_MS = 30_000
const DEFAULT_RPC_PROBE_TIMEOUT_MS = 5_000

// ─── Soroban configuration resolved from env ────────────────────────────────

export interface SorobanConfig {
  contractId: string
  networkPassphrase: string
  sourceAccount: string
  rpcUrls: string[]
  rpcUrl?: string // Backward compatibility
  secretKey: string
  submitPollIntervalMs: number
  submitPollMaxAttempts: number
  rpcTimeoutMs: number
  submitTimeoutMs: number
  /** Transaction validity window in seconds (SOROBAN_TX_TIMEOUT_SECS). Default 30. */
  txTimeoutSecs?: number
  submitRetry: RetryConfig
}

const positiveIntFromEnv = (key: string, fallback: number): number => {
  const raw = process.env[key]
  if (raw === undefined || raw === '') return fallback

  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

let _cachedSubmitRetryConfig: RetryConfig | null = null

const getSubmitRetryConfig = (): RetryConfig => {
  if (_cachedSubmitRetryConfig) return _cachedSubmitRetryConfig
  _cachedSubmitRetryConfig = {
    maxAttempts: positiveIntFromEnv('RETRY_MAX_ATTEMPTS', DEFAULT_SUBMIT_RETRY_MAX_ATTEMPTS),
    initialBackoffMs: positiveIntFromEnv('RETRY_BACKOFF_MS', DEFAULT_SUBMIT_RETRY_BACKOFF_MS),
    maxBackoffMs: positiveIntFromEnv('SOROBAN_SUBMIT_RETRY_MAX_BACKOFF_MS', DEFAULT_SUBMIT_RETRY_MAX_BACKOFF_MS),
    backoffMultiplier: DEFAULT_SUBMIT_RETRY_BACKOFF_MULTIPLIER,
    jitterFactor: DEFAULT_SUBMIT_RETRY_JITTER_FACTOR,
  }
  return _cachedSubmitRetryConfig
}

/**
 * Resolved once per process — env is static for the process lifetime.
 * `undefined` means not yet resolved; `null` means submit mode unavailable.
 */
let cachedSorobanConfig: SorobanConfig | null | undefined

/**
 * Returns the Soroban config only when ALL required env vars are present.
 * Acts as the feature-flag: if any var is missing, submit mode is unavailable.
 * Result is cached for the process lifetime (see `resetSorobanConfig` for tests).
 */
export const getSorobanConfig = (): SorobanConfig | null => {
  if (cachedSorobanConfig !== undefined) {
    return cachedSorobanConfig
  }

  const contractId = process.env.SOROBAN_CONTRACT_ID
  const networkPassphrase = process.env.SOROBAN_NETWORK_PASSPHRASE
  const sourceAccount = process.env.SOROBAN_SOURCE_ACCOUNT
  const rpcUrls = (process.env.SOROBAN_RPC_URLS || process.env.SOROBAN_RPC_URL)?.split(',').map(url => url.trim()).filter(url => url.length > 0)
  const secretKey = process.env.SOROBAN_SECRET_KEY

  if (!contractId || !networkPassphrase || !sourceAccount || !rpcUrls || rpcUrls.length === 0 || !secretKey) {
    cachedSorobanConfig = null
    return cachedSorobanConfig
  }

  cachedSorobanConfig = {
    contractId,
    networkPassphrase,
    sourceAccount,
    rpcUrls,
    rpcUrl: rpcUrls[0], // Backward compatibility
    secretKey,
    submitPollIntervalMs: positiveIntFromEnv('SOROBAN_SUBMIT_POLL_INTERVAL_MS', DEFAULT_SUBMIT_POLL_INTERVAL_MS),
    submitPollMaxAttempts: positiveIntFromEnv('SOROBAN_SUBMIT_POLL_MAX_ATTEMPTS', DEFAULT_SUBMIT_POLL_MAX_ATTEMPTS),
    rpcTimeoutMs: positiveIntFromEnv('SOROBAN_RPC_TIMEOUT_MS', DEFAULT_RPC_TIMEOUT_MS),
    submitTimeoutMs: positiveIntFromEnv('SOROBAN_SUBMIT_TIMEOUT_MS', 60_000),
    txTimeoutSecs: positiveIntFromEnv('SOROBAN_TX_TIMEOUT_SECS', 30),
    submitRetry: getSubmitRetryConfig(),
  }
  return cachedSorobanConfig
}

/** Clear cached Soroban config. For testing only. */
export const resetSorobanConfig = (): void => {
  cachedSorobanConfig = undefined
}

/**
 * Whether the backend is configured to submit Soroban transactions.
 * Useful for health checks and observability.
 */
export const isSorobanSubmitEnabled = (): boolean => getSorobanConfig() !== null

// ─── RPC endpoint pool ────────────────────────────────────────────────────────

export type EndpointStatus = 'healthy' | 'degraded' | 'down'

export interface RpcEndpointHealth {
  maskedUrl: string
  status: EndpointStatus
  failureCount: number
  lastFailureAt: string | null
  lastProbeAt: string | null
}

interface EndpointState {
  url: string
  status: EndpointStatus
  consecutiveFailures: number
  lastFailureAt: number | null
  lastProbeAt: number | null
}

type ProbeFunction = (url: string, timeoutMs: number) => Promise<boolean>

const maskUrl = (url: string): string => {
  try {
    const parsed = new URL(url)
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return '[invalid-url]'
  }
}

const defaultProbe: ProbeFunction = async (url: string, timeoutMs: number): Promise<boolean> => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'getHealth', id: 1 }),
      signal: controller.signal,
    })
    return res.ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

export class SorobanRpcPool {
  private readonly states: EndpointState[]
  readonly failureThreshold: number
  readonly probeIntervalMs: number
  readonly probeTimeoutMs: number
  private readonly probeFn: ProbeFunction
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(
    urls: string[],
    options?: {
      failureThreshold?: number
      probeIntervalMs?: number
      probeTimeoutMs?: number
      probe?: ProbeFunction
    },
  ) {
    if (urls.length === 0) throw new Error('SorobanRpcPool requires at least one URL')
    this.states = urls.map((url) => ({
      url,
      status: 'healthy' as EndpointStatus,
      consecutiveFailures: 0,
      lastFailureAt: null,
      lastProbeAt: null,
    }))
    this.failureThreshold = options?.failureThreshold ?? DEFAULT_RPC_FAILURE_THRESHOLD
    this.probeIntervalMs = options?.probeIntervalMs ?? DEFAULT_RPC_PROBE_INTERVAL_MS
    this.probeTimeoutMs = options?.probeTimeoutMs ?? DEFAULT_RPC_PROBE_TIMEOUT_MS
    this.probeFn = options?.probe ?? defaultProbe
  }

  /** Returns URLs ordered by health — healthy first, degraded next, down last. */
  getOrderedUrls(): string[] {
    const order: Record<EndpointStatus, number> = { healthy: 0, degraded: 1, down: 2 }
    return [...this.states]
      .sort((a, b) => order[a.status] - order[b.status])
      .map((s) => s.url)
  }

  isAvailable(url: string): boolean {
    const state = this.states.find((s) => s.url === url)
    return !!state && state.status !== 'down'
  }

  recordSuccess(url: string): void {
    const state = this.states.find((s) => s.url === url)
    if (!state) return
    state.status = 'healthy'
    state.consecutiveFailures = 0
  }

  recordFailure(url: string): void {
    const state = this.states.find((s) => s.url === url)
    if (!state) return
    state.consecutiveFailures += 1
    state.lastFailureAt = Date.now()
    if (state.consecutiveFailures >= this.failureThreshold) {
      state.status = 'down'
    } else {
      state.status = 'degraded'
    }
  }

  getHealthStatuses(): RpcEndpointHealth[] {
    return this.states.map((s) => ({
      maskedUrl: maskUrl(s.url),
      status: s.status,
      failureCount: s.consecutiveFailures,
      lastFailureAt: s.lastFailureAt ? new Date(s.lastFailureAt).toISOString() : null,
      lastProbeAt: s.lastProbeAt ? new Date(s.lastProbeAt).toISOString() : null,
    }))
  }

  startProbing(): void {
    if (this.timer) return
    this.timer = setInterval(() => void this._probeDownEndpoints(), this.probeIntervalMs)
    if (typeof this.timer.unref === 'function') {
      this.timer.unref()
    }
  }

  stopProbing(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** Force-probe all down endpoints immediately (useful in tests). */
  async probeNow(): Promise<void> {
    await this._probeDownEndpoints()
  }

  private async _probeDownEndpoints(): Promise<void> {
    // Probe both 'down' and 'degraded' endpoints.
    //
    // 'degraded' endpoints are deprioritised by getOrderedUrls(), so they stop
    // receiving organic traffic once healthier alternatives exist. Without
    // explicit probing here they have no path back to 'healthy': organic
    // calls won't reach them (ordering steers requests elsewhere) and the
    // background job previously only checked 'down'. Including 'degraded'
    // ensures recovery is possible for any non-healthy endpoint.
    const probes = this.states
      .filter((s) => s.status === 'down' || s.status === 'degraded')
      .map(async (state) => {
        state.lastProbeAt = Date.now()
        const healthy = await this.probeFn(state.url, this.probeTimeoutMs)
        if (healthy) {
          state.status = 'healthy'
          state.consecutiveFailures = 0
          log('info', 'soroban.rpc_pool.endpoint_recovered', { endpoint: maskUrl(state.url) })
        }
      })
    await Promise.all(probes)
  }
}

// ─── Module-level pool ────────────────────────────────────────────────────────

let _rpcPool: SorobanRpcPool | null = null

const getOrCreatePool = (config: SorobanConfig): SorobanRpcPool => {
  if (!_rpcPool) {
    _rpcPool = new SorobanRpcPool(config.rpcUrls, {
      failureThreshold: positiveIntFromEnv('SOROBAN_RPC_FAILURE_THRESHOLD', DEFAULT_RPC_FAILURE_THRESHOLD),
      probeIntervalMs: positiveIntFromEnv('SOROBAN_RPC_PROBE_INTERVAL_MS', DEFAULT_RPC_PROBE_INTERVAL_MS),
      probeTimeoutMs: positiveIntFromEnv('SOROBAN_RPC_PROBE_TIMEOUT_MS', DEFAULT_RPC_PROBE_TIMEOUT_MS),
    })
    _rpcPool.startProbing()
  }
  return _rpcPool
}

/** Create an isolated pool (primarily for testing). */
export const createRpcPool = (
  urls: string[],
  options?: ConstructorParameters<typeof SorobanRpcPool>[1],
): SorobanRpcPool => new SorobanRpcPool(urls, options)

/** Stop background probing and clear the module-level pool. For testing. */
export const resetRpcPool = (): void => {
  if (_rpcPool) {
    _rpcPool.stopProbing()
    _rpcPool = null
  }
}

/** Returns per-endpoint health for external health checks. Null when not yet initialised. */
export const getRpcPoolHealth = (): RpcEndpointHealth[] | null =>
  _rpcPool ? _rpcPool.getHealthStatuses() : null

const DEFAULT_TX_TIMEOUT_SECS = 30
const MAX_TRY_AGAIN_RESENDS = 3
const LEDGER_CLOSE_MARGIN_MS = 5_000

export type SorobanTxErrorKind = 'contract' | 'tx' | 'expired'

/** Structured submission failure: `{ kind: 'contract', code }`, `{ kind: 'tx', code }` or `{ kind: 'expired' }`. */
export class SorobanTxError extends Error {
  constructor(message: string, readonly kind: SorobanTxErrorKind, readonly code: string) {
    super(message)
    this.name = 'SorobanTxError'
  }
}

interface DecodedTransactionResult {
  result(): {
    switch(): { name: string }
    results?(): Array<{ tr?: () => { value?: () => { switch?: () => { name?: string } } } }>
  }
}

/** Decode a TransactionResult (object or base64 XDR) into a structured code. */
export function decodeTxResult(
  raw: unknown,
  xdr: { TransactionResult: { fromXDR: (input: string, format: 'base64') => unknown } },
): { kind: 'contract' | 'tx'; code: string } | null {
  if (!raw) return null
  try {
    // SDK v17 exposes XDR unions as properties (`type`), older versions as accessor functions; read both.
    const get = (o: any, k: string): any => (typeof o?.[k] === 'function' ? o[k]() : o?.[k])
    const unionName = (u: any): any => (typeof u?.switch === 'function' ? u.switch()?.name : u?.type)
    const TxResult = xdr.TransactionResult
    const res: any = typeof raw === 'string'
      ? (TxResult.fromXdr ? TxResult.fromXdr(raw, 'base64') : TxResult.fromXDR(raw, 'base64'))
      : raw
    const result = get(res, 'result')
    const code: string | undefined = unionName(result)
    if (!code) return null
    if (code === 'txFailed') {
      const tr = get(get(result, 'results')?.[0], 'tr')
      const inner = typeof tr?.value === 'function' ? tr.value() : tr?.[`${tr?.type}Result`]
      const opCode: string | undefined = unionName(inner)
      if (opCode && opCode !== 'invokeHostFunctionSuccess') return { kind: 'contract', code: opCode }
    }
    return { kind: 'tx', code }
  } catch {
    return null
  }
}

/** Serialises submissions per source account, then runs the real submit. */
async function submitTransaction(
  config: SorobanConfig,
  methodName: string,
  scVals: StellarXdr.ScVal[],
  loadSdk: StellarSdkLoader = () => import('@stellar/stellar-sdk'),
  pool?: SorobanRpcPool,
): Promise<{ txHash: string }> {
  return runInSubmitLane(config.sourceAccount, () =>
    submitTransactionInLane(config, methodName, scVals, loadSdk, pool),
  )
}

// ─── Internal helper for transaction submission ───────────────────────────────

/**
 * Common transaction submission logic shared by all contract methods.
 * Handles prepare, sign, send, and poll for completion.
 *
 * Accepts an optional pool. When omitted, uses (or lazily creates) the
 * module-level pool so production calls are covered automatically.
 *
 * Failover strategy:
 *  - Pre-send steps (getAccount, prepareTransaction) use per-call retryRpc.
 *    If all retries fail with a network error the endpoint is demoted and the
 *    next healthy pool endpoint is tried.
 *  - Once sendTransaction returns a response (committed), the endpoint is
 *    locked in for the polling phase to avoid double-submission.
 */
async function submitTransactionInLane(
  config: SorobanConfig,
  methodName: string,
  scVals: StellarXdr.ScVal[],
  loadSdk: StellarSdkLoader = () => import('@stellar/stellar-sdk'),
  pool?: SorobanRpcPool,
): Promise<{ txHash: string }> {
  const tracer = getTracer()
  return tracer.withSpan(
    `soroban.${methodName}`,
    async (span) => {
      const startedAt = Date.now()
      let outcome: 'success' | 'failure' = 'failure'
      try {
      span.setAttribute('soroban.method', methodName)
      span.setAttribute('soroban.contract_id', config.contractId)

      const {
        Keypair,
        Contract,
        rpc: SorobanRpc,
        TransactionBuilder,
        BASE_FEE,
        xdr,
      } = await loadSdk()

      const keypair = Keypair.fromSecret(config.secretKey)
      const contract = new Contract(config.contractId)
      const callOp = contract.call(methodName, ...scVals)

      const activePool = pool ?? getOrCreatePool(config)
      const orderedUrls = activePool.getOrderedUrls()

      span.setAttribute('soroban.rpc_endpoints', orderedUrls.length)

      let lastError: Error = new Error('All RPC endpoints failed')

      for (const url of orderedUrls) {
        if (!activePool.isAvailable(url)) continue

        // Tracks whether sendTransaction returned a result. Once set, we must not
        // switch endpoints — the transaction may already be in the mempool.
        let responseHash: string | null = null

        try {
          const server = new SorobanRpc.Server(url)

          const txTimeoutSecs = config.txTimeoutSecs ?? DEFAULT_TX_TIMEOUT_SECS

          const buildSigned = async () => {
            const account = await retryRpc('getAccount', config, () =>
              server.getAccount(config.sourceAccount),
            )
            const tx = new TransactionBuilder(account, {
              fee: BASE_FEE,
              networkPassphrase: config.networkPassphrase,
            })
              .addOperation(callOp)
              .setTimeout(txTimeoutSecs)
              .build()
            const p = await retryRpc('prepareTransaction', config, () =>
              server.prepareTransaction(tx),
            )
            p.sign(keypair)
            return p
          }

          let prepared = await buildSigned()
          let maxTimeMs = Date.now() + txTimeoutSecs * 1000
          let rebuilt = false
          let resends = 0
          let response: Awaited<ReturnType<typeof server.sendTransaction>>

          // sendTransaction is retried on the SAME endpoint for transient network
          // errors; switching endpoints only happens if it never returns at all.
          for (;;) {
            response = await retryRpc('sendTransaction', config, () =>
              server.sendTransaction(prepared),
            )
            if (response.status === 'TRY_AGAIN_LATER') {
              // Not accepted: resend the SAME signed envelope (no new sequence).
              if (resends >= MAX_TRY_AGAIN_RESENDS) {
                throw new SorobanTxError('try_again_later_exhausted', 'tx', 'try_again_later_exhausted')
              }
              resends += 1
              await sleep(config.submitRetry.initialBackoffMs * 2 ** (resends - 1))
              continue
            }
            if (response.status === 'ERROR') {
              const decoded = decodeTxResult(response.errorResult, xdr)
              if (decoded?.code === 'txBadSeq' && !rebuilt) {
                rebuilt = true
                prepared = await buildSigned()
                maxTimeMs = Date.now() + txTimeoutSecs * 1000
                continue
              }
              activePool.recordFailure(url)
              throw new SorobanTxError(
                `Soroban sendTransaction failed: ${decoded?.code ?? response.status}`,
                decoded?.kind ?? 'tx',
                decoded?.code ?? 'error',
              )
            }
            break
          }
          // PENDING and DUPLICATE are both accepted: poll the hash. No resend after this.
          responseHash = response.hash

          const deadline = Date.now() + config.submitTimeoutMs
          const pollConfig: RetryConfig = {
            maxAttempts: config.submitPollMaxAttempts,
            initialBackoffMs: config.submitPollIntervalMs,
            maxBackoffMs: config.submitPollIntervalMs,
            backoffMultiplier: 1,
            jitterFactor: 0,
          }

          const getResponse = await retryWithBackoff(
            async () => {
              if (Date.now() >= maxTimeMs + LEDGER_CLOSE_MARGIN_MS) {
                throw new SorobanTxError('Soroban transaction expired before inclusion', 'expired', 'expired')
              }
              if (Date.now() >= deadline) {
                throw new SorobanTimeoutError(response.hash, config.submitTimeoutMs)
              }
              const result = await server.getTransaction(response.hash)
              if (result.status === 'NOT_FOUND') {
                throw Object.assign(new Error('transaction_pending'), { retryable: true })
              }
              return result
            },
            pollConfig,
            (err) =>
              Boolean(
                err &&
                  typeof err === 'object' &&
                  'retryable' in err &&
                  (err as { retryable?: unknown }).retryable,
              ),
          )

          if (getResponse.status !== 'SUCCESS') {
            const resultXdr = 'resultXdr' in getResponse ? getResponse.resultXdr : undefined
            const decoded = decodeTxResult(resultXdr, xdr)
            throw new SorobanTxError(
              `Soroban transaction did not succeed: ${getResponse.status}${decoded ? ` (${decoded.code})` : ''}`,
              decoded?.kind ?? 'tx',
              decoded?.code ?? String(getResponse.status),
            )
          }

          activePool.recordSuccess(url)
          span.setAttribute('soroban.tx_hash', response.hash)
          span.setStatus({ code: 'OK' })
          outcome = 'success'
          return { txHash: response.hash }

        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err))
          lastError = error

          // sendTransaction already returned a response — the tx is committed to
          // this endpoint. Do not switch (prevents double-submit).
          if (responseHash !== null) {
            span.recordException(error)
            span.setStatus({ code: 'ERROR', message: error.message })
            throw error
          }

          // Network error before sendTransaction committed → demote and try next endpoint.
          if (isRetryableSorobanRpcError(error)) {
            activePool.recordFailure(url)
            span.addEvent('rpc_failover', { 'rpc.endpoint': maskUrl(url), 'error.message': error.message })
            log('warn', 'soroban.rpc_pool.failover', {
              endpoint: maskUrl(url),
              error: error.message,
              method: methodName,
            })
            continue
          }

          // Non-network error (contract error, invalid args, etc.) → propagate.
          span.recordException(error)
          span.setStatus({ code: 'ERROR', message: error.message })
          throw error
        }
      }

      span.recordException(lastError)
      span.setStatus({ code: 'ERROR', message: lastError.message })
      throw lastError
      } finally {
        recordSorobanTransaction(methodName, outcome, Date.now() - startedAt)
      }
    },
  )
}

// ─── Soroban SDK abstraction (mockable for tests) ───────────────────────────

/**
 * Thin wrapper around the Stellar SDK operations needed for submit.
 * Extracted as a named export so tests can replace it without touching env.
 */
export interface SorobanClient {
  submitVaultCreation(
    config: SorobanConfig,
    args: Record<string, unknown>,
  ): Promise<{ txHash: string }>
  submitStake(
    config: SorobanConfig,
    args: Record<string, unknown>,
  ): Promise<{ txHash: string }>
  submitStakeWithMemo(
    config: SorobanConfig,
    args: Record<string, unknown>,
  ): Promise<{ txHash: string }>
  submitCheckIn(
    config: SorobanConfig,
    args: Record<string, unknown>,
  ): Promise<{ txHash: string }>
  submitSlash(
    config: SorobanConfig,
    args: Record<string, unknown>,
  ): Promise<{ txHash: string }>
  submitClaim(
    config: SorobanConfig,
    args: Record<string, unknown>,
  ): Promise<{ txHash: string }>
  submitWithdraw(
    config: SorobanConfig,
    args: Record<string, unknown>,
  ): Promise<{ txHash: string }>
  getVault(
    config: SorobanConfig,
    vaultId: string,
  ): Promise<OnChainVaultState | null>
}

export interface OnChainVaultState {
  vault_id: string
  amount: string
  verifier: string
  success_destination: string
  failure_destination: string
  status: 'active' | 'completed' | 'failed' | 'cancelled'
}

type StellarSdkLoader = () => Promise<typeof import('@stellar/stellar-sdk')>

const withRpcTimeout = async <T>(
  operation: Promise<T>,
  operationName: string,
  timeoutMs: number,
): Promise<T> => {
  let timeout: NodeJS.Timeout | undefined

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      reject(new Error(`Soroban RPC ${operationName} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
  })

  try {
    return await Promise.race([operation, timeoutPromise])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

const isRetryableSorobanRpcError = (error: Error): boolean => {
  const message = error.message.toLowerCase()
  return (
    message.includes('timeout') ||
    message.includes('timed out') ||
    message.includes('connection') ||
    message.includes('network') ||
    message.includes('econnreset') ||
    message.includes('econnrefused') ||
    message.includes('enotfound') ||
    message.includes('etimedout') ||
    message.includes('socket') ||
    message.includes('429') ||
    message.includes('rate limit') ||
    message.includes('too many requests') ||
    message.includes('503') ||
    message.includes('502') ||
    message.includes('504')
  )
}

const retryRpc = async <T>(
  operationName: string,
  config: SorobanConfig,
  operation: () => Promise<T>,
): Promise<T> => {
  return retryWithBackoff(
    () => withRpcTimeout(operation(), operationName, config.rpcTimeoutMs),
    config.submitRetry,
    isRetryableSorobanRpcError,
  )
}

/**
 * Default production client that calls the real Stellar SDK.
 * Imported lazily so the module loads even when @stellar/stellar-sdk
 * is not fully configured (e.g. in unit test environments).
 *
 * An optional `pool` can be supplied to override the module-level endpoint
 * pool — useful in tests that need deterministic endpoint routing.
 */
export const createDefaultSorobanClient = (
  loadSdk: StellarSdkLoader = () => import('@stellar/stellar-sdk'),
  pool?: SorobanRpcPool,
): SorobanClient => ({
  async submitVaultCreation(config, args) {
    const { nativeToScVal } = await loadSdk()
    return submitTransaction(
      config,
      'create_vault',
      [
        nativeToScVal(args.vaultId, { type: 'string' }),
        nativeToScVal(args.amount, { type: 'string' }),
        nativeToScVal(args.verifier, { type: 'string' }),
        nativeToScVal(args.successDestination, { type: 'string' }),
        nativeToScVal(args.failureDestination, { type: 'string' }),
      ],
      loadSdk,
      pool,
    )
  },

  async submitStake(config, args) {
    const { nativeToScVal } = await loadSdk()
    return submitTransaction(
      config,
      'stake',
      [
        nativeToScVal(args.vaultId, { type: 'string' }),
        nativeToScVal(args.amount, { type: 'string' }),
      ],
      loadSdk,
      pool,
    )
  },

  async submitStakeWithMemo(config, args) {
    const { nativeToScVal, xdr } = await loadSdk()
    const memoHex = typeof args.memo === 'string' ? args.memo : ''
    const memoBytes = Buffer.from(memoHex, 'hex')
    const memoScVal = xdr.ScVal.scvBytes(memoBytes)
    return submitTransaction(
      config,
      'stake_with_memo',
      [
        nativeToScVal(args.vaultId, { type: 'string' }),
        nativeToScVal(args.amount, { type: 'string' }),
        memoScVal,
      ],
      loadSdk,
      pool,
    )
  },

  async submitCheckIn(config, args) {
    const { nativeToScVal, xdr } = await loadSdk()
    // evidence_hash is a 32-byte Buffer encoded as hex string from the backend.
    const hashHex = args.evidenceHash as string
    const hashBytes = Buffer.from(hashHex, 'hex')
    const evidenceHashScVal = xdr.ScVal.scvBytes(hashBytes)
    return submitTransaction(
      config,
      'check_in',
      [
        nativeToScVal(args.vaultId, { type: 'string' }),
        nativeToScVal(args.milestoneId, { type: 'string' }),
        evidenceHashScVal,
      ],
      loadSdk,
      pool,
    )
  },

  async submitSlash(config, args) {
    const { nativeToScVal } = await loadSdk()
    return submitTransaction(
      config,
      'slash_on_miss',
      [
        nativeToScVal(args.vaultId, { type: 'string' }),
        nativeToScVal(args.milestoneId, { type: 'string' }),
      ],
      loadSdk,
      pool,
    )
  },

  async submitClaim(config, args) {
    const { nativeToScVal } = await loadSdk()
    return submitTransaction(
      config,
      'claim',
      [nativeToScVal(args.vaultId, { type: 'string' })],
      loadSdk,
      pool,
    )
  },

  async submitWithdraw(config, args) {
    const { nativeToScVal } = await loadSdk()
    return submitTransaction(
      config,
      'withdraw',
      [nativeToScVal(args.vaultId, { type: 'string' })],
      loadSdk,
      pool,
    )
  },
  async getVault(config, vaultId) {
    const {
      Contract,
      rpc: SorobanRpc,
      TransactionBuilder,
      BASE_FEE,
      nativeToScVal,
      scValToNative,
    } = await import('@stellar/stellar-sdk')

    try {
      const rpcUrl = config.rpcUrl ?? config.rpcUrls[0]
      if (!rpcUrl) throw new Error('Soroban RPC URL is not configured')

      const server = new SorobanRpc.Server(rpcUrl)
      const contract = new Contract(config.contractId)
      const callOp = contract.call('get_vault', nativeToScVal(vaultId, { type: 'string' }))
      const account = await server.getAccount(config.sourceAccount)
      const tx = new TransactionBuilder(account, {
        fee: BASE_FEE,
        networkPassphrase: config.networkPassphrase,
      })
        .addOperation(callOp)
        .setTimeout(30)
        .build()

      const result = await server.simulateTransaction(tx)

      if (!('result' in result) || result.result == null) {
        return null
      }

      const decoded = scValToNative(result.result.retval)

      return {
        vault_id: decoded.vault_id || vaultId,
        amount: decoded.amount || '0',
        verifier: decoded.verifier || '',
        success_destination: decoded.success_destination || '',
        failure_destination: decoded.failure_destination || '',
        status: decoded.status || 'active',
      }
    } catch (error) {
      log('error', 'soroban.get_vault_error', { vaultId, error: error instanceof Error ? error.message : 'Unknown error' })
      return null
    }
  },
})

export const defaultSorobanClient: SorobanClient = createDefaultSorobanClient()

// Allow overriding the client (for tests)
let _client: SorobanClient = defaultSorobanClient

export const setSorobanClient = (client: SorobanClient): void => {
  _client = client
}

export const resetSorobanClient = (): void => {
  _client = defaultSorobanClient
}

export const getSorobanClient = (): SorobanClient => _client

/**
 * Builds the on-chain staking payload descriptor for a vault.
 * Mirrors `buildPayload` (vault creation) but operates on the
 * `StakeInput` shape — no persisted vault is required because the
 * stake path derives everything it needs from the input itself.
 *
 * Repeated calls with the same `StakeInput` produce identical payloads
 * (idempotent client-side). On-chain idempotency is a contract concern.
 */
const buildStakePayload = (input: StakeInput): StakeResponse['payload'] => {
  return {
    contractId: input.onChain?.contractId ?? process.env.SOROBAN_CONTRACT_ID ?? DEFAULT_CONTRACT_ID,
    networkPassphrase:
      input.onChain?.networkPassphrase ??
      process.env.SOROBAN_NETWORK_PASSPHRASE ??
      'Test SDF Network ; September 2015',
    sourceAccount: input.onChain?.sourceAccount ?? process.env.SOROBAN_SOURCE_ACCOUNT ?? DEFAULT_SOURCE_ACCOUNT,
    method: 'stake',
    args: {
      vaultId: input.vaultId,
      amount: input.amount,
      user: input.user,
    },
  }
}

/**
 * Builds the on-chain staking-with-memo payload descriptor for a vault.
 * The memo is a hex-encoded Bytes payload (e.g. an idempotency key
 * derived from `vaultId + amount`). It is bound to the on-chain funding
 * event for off-chain correlation.
 *
 * `memo` on the input is optional. When absent or empty, the payload
 * simply omits the memo argument — no throw. When present, the memo
 * must be a valid even-length hex string whose decoded byte length
 * falls in `[1, MEMO_MAX_BYTES]`; otherwise the function throws so
 * callers see the failure synchronously rather than after a chain
 * submission.
 */
const buildStakeWithMemoPayload = (
  input: StakeWithMemoInput,
): StakeWithMemoResponse['payload'] => {
  const baseArgs: Record<string, unknown> = {
    vaultId: input.vaultId,
    amount: input.amount,
    user: input.user,
  }

  if (input.memo !== undefined && input.memo !== null && input.memo !== '') {
    const memoHex = input.memo
    if (memoHex.length % 2 !== 0) {
      throw new Error('Memo must be an even-length hex string')
    }
    const memoBytes = Buffer.from(memoHex, 'hex')
    // Buffer.from silently drops non-hex characters; verify the re-encoded
    // length matches so malformed input (e.g. 'zz') is reliably rejected.
    if (memoBytes.length * 2 !== memoHex.length) {
      throw new Error('Memo contains non-hex characters')
    }
    if (memoBytes.length === 0) {
      throw new Error('Memo cannot decode to zero bytes')
    }
    if (memoBytes.length > MEMO_MAX_BYTES) {
      throw new MemoTooLongError(memoBytes.length, MEMO_MAX_BYTES)
    }
    baseArgs.memo = memoBytes.toString('hex')
  }

  return {
    contractId: input.onChain?.contractId ?? process.env.SOROBAN_CONTRACT_ID ?? DEFAULT_CONTRACT_ID,
    networkPassphrase:
      input.onChain?.networkPassphrase ??
      process.env.SOROBAN_NETWORK_PASSPHRASE ??
      'Test SDF Network ; September 2015',
    sourceAccount: input.onChain?.sourceAccount ?? process.env.SOROBAN_SOURCE_ACCOUNT ?? DEFAULT_SOURCE_ACCOUNT,
    method: 'stake_with_memo',
    args: baseArgs,
  }
}

// Re-export the validators so callers can detect memo-size violations
// without importing from ../types/vaults if they only need this module.
export { buildStakePayload, buildStakeWithMemoPayload }

/**
 * Builds the on-chain payload for staking into a vault.
 * Mirrors the same idempotent pattern as `buildVaultCreationPayload`:
 * repeated calls with the same input produce identical payloads.
 *
 * Feature-flagged: real submission only occurs when Soroban env vars
 * are fully configured.
 */
export const buildVaultStakePayload = async (
  input: StakeInput,
): Promise<StakeResponse> => {
  const mode = input.onChain?.mode ?? 'build'
  const payload = buildStakePayload(input)

  if (mode !== 'submit') {
    return {
      mode,
      payload,
      submission: { attempted: false, status: 'not_requested' },
    }
  }

  const config = getSorobanConfig()
  if (!config) {
    log('warn', 'soroban.submit_not_configured', { vaultId: input.vaultId })
    return {
      mode,
      payload,
      submission: { attempted: true, status: 'not_configured' },
    }
  }

  try {
    log('info', 'soroban.submit_start', { vaultId: input.vaultId })
    const { txHash } = await _client.submitStake(config, payload.args)
    log('info', 'soroban.submit_success', { vaultId: input.vaultId, txHash })

    return {
      mode,
      payload,
      submission: { attempted: true, status: 'success', txHash },
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown submission error'
    log('error', 'soroban.submit_error', { vaultId: input.vaultId, error: message })

    return {
      mode,
      payload,
      submission: { attempted: true, status: 'error', error: message },
    }
  }
}

/**
 * Builds the on-chain payload for staking with an optional memo.
 * The memo is a hex-encoded Bytes payload bound to the vault funding
 * event for off-chain correlation (e.g. tx idempotency key).
 *
 * Throws MemoTooLongError if the decoded memo exceeds MEMO_MAX_BYTES.
 */
export const buildVaultStakeWithMemoPayload = async (
  input: StakeWithMemoInput,
): Promise<StakeWithMemoResponse> => {
  const mode = input.onChain?.mode ?? 'build'
  const payload = buildStakeWithMemoPayload(input)

  if (mode !== 'submit') {
    return {
      mode,
      payload,
      submission: { attempted: false, status: 'not_requested' },
    }
  }

  const config = getSorobanConfig()
  if (!config) {
    log('warn', 'soroban.submit_not_configured', { vaultId: input.vaultId })
    return {
      mode,
      payload,
      submission: { attempted: true, status: 'not_configured' },
    }
  }

  try {
    log('info', 'soroban.submit_start', { vaultId: input.vaultId })
    const { txHash } = await _client.submitStakeWithMemo(config, payload.args)
    log('info', 'soroban.submit_success', { vaultId: input.vaultId, txHash })

    return {
      mode,
      payload,
      submission: { attempted: true, status: 'success', txHash },
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown submission error'
    log('error', 'soroban.submit_error', { vaultId: input.vaultId, error: message })

    return {
      mode,
      payload,
      submission: { attempted: true, status: 'error', error: message },
    }
  }
}

// ─── Structured logging helper (no PII) ─────────────────────────────────────

const log = (level: 'info' | 'warn' | 'error', event: string, data: Record<string, unknown> = {}): void => {
  const entry = {
    level,
    service: 'disciplr-backend',
    component: 'soroban',
    event,
    ts: new Date().toISOString(),
    ...data,
  }
  if (level === 'error') {
    console.error(JSON.stringify(entry))
  } else {
    console.log(JSON.stringify(entry))
  }
}

// ─── Build payload (existing behaviour, unchanged for mode=build) ───────────

const buildPayload = (
  input: CreateVaultInput,
  vault: PersistedVault,
): VaultCreateResponse['onChain']['payload'] => {
  return {
    contractId: input.onChain?.contractId ?? process.env.SOROBAN_CONTRACT_ID ?? DEFAULT_CONTRACT_ID,
    networkPassphrase:
      input.onChain?.networkPassphrase ?? process.env.SOROBAN_NETWORK_PASSPHRASE ?? 'Test SDF Network ; September 2015',
    sourceAccount: input.onChain?.sourceAccount ?? process.env.SOROBAN_SOURCE_ACCOUNT ?? DEFAULT_SOURCE_ACCOUNT,
    method: 'create_vault',
    args: {
      vaultId: vault.id,
      amount: vault.amount,
      verifier: normalizeToClassicAddress(vault.verifier),
      successDestination: normalizeToClassicAddress(vault.successDestination),
      failureDestination: normalizeToClassicAddress(vault.failureDestination),
      token: input.onChain?.token,
      milestones: vault.milestones.map((milestone) => ({
        id: milestone.id,
        title: milestone.title,
        amount: milestone.amount,
        dueDate: milestone.dueDate,
      })),
    },
  }
}

// ─── Types for lifecycle method responses ───────────────────────────────────

export interface VaultLifecycleResponse {
  method: string
  args: Record<string, unknown>
  submission: {
    attempted: boolean
    status: 'success' | 'not_configured' | 'error'
    txHash?: string
    error?: string
  }
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Builds the on-chain payload for vault creation.
 * When mode is 'submit' AND the backend is fully configured, performs an
 * actual Soroban transaction submission. The call is idempotent on the
 * client side: repeated calls with the same vault id produce the same
 * payload structure (the contract itself must enforce on-chain idempotency).
 *
 * Feature-flagged: real submission only occurs when SOROBAN_CONTRACT_ID,
 * SOROBAN_NETWORK_PASSPHRASE, SOROBAN_SOURCE_ACCOUNT, SOROBAN_RPC_URL,
 * and SOROBAN_SECRET_KEY are all set in the environment.
 */
export const buildVaultCreationPayload = async (
  input: CreateVaultInput,
  vault: PersistedVault,
): Promise<VaultCreateResponse['onChain']> => {
  const mode = input.onChain?.mode ?? 'build'
  const payload = buildPayload(input, vault)

  if (mode !== 'submit') {
    return {
      mode,
      payload,
      submission: { attempted: false, status: 'not_requested' },
    }
  }

  const config = getSorobanConfig()
  if (!config) {
    log('warn', 'soroban.submit_not_configured', { vaultId: vault.id })
    return {
      mode,
      payload,
      submission: { attempted: true, status: 'not_configured' },
    }
  }

  try {
    log('info', 'soroban.submit_start', { vaultId: vault.id })
    const { txHash } = await _client.submitVaultCreation(config, payload.args)
    log('info', 'soroban.submit_success', { vaultId: vault.id, txHash })

    return {
      mode,
      payload,
      submission: { attempted: true, status: 'success', txHash },
    }
  } catch (err) {
    const appError = AppError.fromContractError(err)
    if (appError) {
      log('error', 'soroban.submit_error_contract', { vaultId: vault.id, code: appError.code, message: appError.message, details: appError.details })
      return {
        mode,
        payload,
        submission: { 
          attempted: true, 
          status: 'error', 
          error: { code: appError.code, message: appError.message, details: appError.details, retryable: appError.retryable }
        },
      }
    }

    const message = err instanceof Error ? err.message : 'Unknown submission error'
    log('error', 'soroban.submit_error', { vaultId: vault.id, error: message })

    return {
      mode,
      payload,
      submission: { attempted: true, status: 'error', error: message },
    }
  }
}

/**
 * Submit a stake transaction for a vault.
 * Returns not_configured if Soroban is not fully configured.
 */
export const submitStake = async (
  vaultId: string,
  amount: string,
): Promise<VaultLifecycleResponse> => {
  const config = getSorobanConfig()
  const args = { vaultId, amount }

  if (!config) {
    log('warn', 'soroban.stake_not_configured', { vaultId })
    return {
      method: 'stake',
      args,
      submission: { attempted: true, status: 'not_configured' },
    }
  }

  try {
    log('info', 'soroban.stake_start', { vaultId })
    const { txHash } = await _client.submitStake(config, args)
    log('info', 'soroban.stake_success', { vaultId, txHash })

    return {
      method: 'stake',
      args,
      submission: { attempted: true, status: 'success', txHash },
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown stake error'
    log('error', 'soroban.stake_error', { vaultId, error: message })

    return {
      method: 'stake',
      args,
      submission: { attempted: true, status: 'error', error: message },
    }
  }
}

/**
 * Submit a check-in transaction for a vault milestone.
 * `evidenceHash` is a 64-character lowercase hex string (SHA-256 of off-chain evidence)
 * that is passed to the contract's `check_in` as a `BytesN<32>` argument, binding the
 * on-chain record to the off-chain evidence artifact.
 * Returns not_configured if Soroban is not fully configured.
 */
export const submitCheckIn = async (
  vaultId: string,
  milestoneId: string,
  evidenceHash: string,
): Promise<VaultLifecycleResponse> => {
  const config = getSorobanConfig()
  const args = { vaultId, milestoneId, evidenceHash }

  if (!config) {
    log('warn', 'soroban.check_in_not_configured', { vaultId, milestoneId })
    return {
      method: 'check_in',
      args,
      submission: { attempted: true, status: 'not_configured' },
    }
  }

  try {
    log('info', 'soroban.check_in_start', { vaultId, milestoneId })
    const { txHash } = await _client.submitCheckIn(config, args)
    log('info', 'soroban.check_in_success', { vaultId, milestoneId, txHash })

    return {
      method: 'check_in',
      args,
      submission: { attempted: true, status: 'success', txHash },
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown check_in error'
    log('error', 'soroban.check_in_error', { vaultId, milestoneId, error: message })

    return {
      method: 'check_in',
      args,
      submission: { attempted: true, status: 'error', error: message },
    }
  }
}

/**
 * Submit a slash_on_miss transaction for a missed milestone.
 * Returns not_configured if Soroban is not fully configured.
 */
export const submitSlash = async (
  vaultId: string,
  milestoneId: string,
): Promise<VaultLifecycleResponse> => {
  const config = getSorobanConfig()
  const args = { vaultId, milestoneId }

  if (!config) {
    log('warn', 'soroban.slash_not_configured', { vaultId, milestoneId })
    return {
      method: 'slash_on_miss',
      args,
      submission: { attempted: true, status: 'not_configured' },
    }
  }

  try {
    log('info', 'soroban.slash_start', { vaultId, milestoneId })
    const { txHash } = await _client.submitSlash(config, args)
    log('info', 'soroban.slash_success', { vaultId, milestoneId, txHash })

    return {
      method: 'slash_on_miss',
      args,
      submission: { attempted: true, status: 'success', txHash },
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown slash error'
    log('error', 'soroban.slash_error', { vaultId, milestoneId, error: message })

    return {
      method: 'slash_on_miss',
      args,
      submission: { attempted: true, status: 'error', error: message },
    }
  }
}

/**
 * Submit a claim transaction for a completed vault.
 * Returns not_configured if Soroban is not fully configured.
 */
export const submitClaim = async (
  vaultId: string,
): Promise<VaultLifecycleResponse> => {
  const config = getSorobanConfig()
  const args = { vaultId }

  if (!config) {
    log('warn', 'soroban.claim_not_configured', { vaultId })
    return {
      method: 'claim',
      args,
      submission: { attempted: true, status: 'not_configured' },
    }
  }

  try {
    log('info', 'soroban.claim_start', { vaultId })
    const { txHash } = await _client.submitClaim(config, args)
    log('info', 'soroban.claim_success', { vaultId, txHash })

    return {
      method: 'claim',
      args,
      submission: { attempted: true, status: 'success', txHash },
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown claim error'
    log('error', 'soroban.claim_error', { vaultId, error: message })

    return {
      method: 'claim',
      args,
      submission: { attempted: true, status: 'error', error: message },
    }
  }
}

/**
 * Submit a withdraw transaction to withdraw remaining funds.
 * Returns not_configured if Soroban is not fully configured.
 */
export const submitWithdraw = async (
  vaultId: string,
): Promise<VaultLifecycleResponse> => {
  const config = getSorobanConfig()
  const args = { vaultId }

  if (!config) {
    log('warn', 'soroban.withdraw_not_configured', { vaultId })
    return {
      method: 'withdraw',
      args,
      submission: { attempted: true, status: 'not_configured' },
    }
  }

  try {
    log('info', 'soroban.withdraw_start', { vaultId })
    const { txHash } = await _client.submitWithdraw(config, args)
    log('info', 'soroban.withdraw_success', { vaultId, txHash })

    return {
      method: 'withdraw',
      args,
      submission: { attempted: true, status: 'success', txHash },
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown withdraw error'
    log('error', 'soroban.withdraw_error', { vaultId, error: message })

    return {
      method: 'withdraw',
      args,
      submission: { attempted: true, status: 'error', error: message },
    }
  }
}
// ─── Slash-on-miss payload builder ──────────────────────────────────────────

/**
 * Builds the on-chain payload descriptor for the slash_on_miss contract call.
 * Does NOT submit a real Soroban transaction; submission is gated behind
 * environment configuration the same way as buildVaultCreationPayload.
 * Status is always 'not_configured' until a real submit path is wired.
 */
export const buildSlashOnMissPayload = (vaultId: string) => {
  return {
    mode: 'submit' as const,
    payload: {
      contractId: process.env.SOROBAN_CONTRACT_ID ?? DEFAULT_CONTRACT_ID,
      networkPassphrase: process.env.SOROBAN_NETWORK_PASSPHRASE ?? 'Test SDF Network ; September 2015',
      sourceAccount: process.env.SOROBAN_SOURCE_ACCOUNT ?? DEFAULT_SOURCE_ACCOUNT,
      method: 'slash_on_miss',
      args: { vaultId },
    },
    submission: {
      attempted: true,
      status: 'not_configured' as const,
    },
  }
}
