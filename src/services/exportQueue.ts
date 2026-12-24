import crypto from 'node:crypto'
import { Buffer } from 'node:buffer'
import { stringify as csvStringify } from 'csv-stringify/sync'
import type { Knex } from 'knex'
import type { BackgroundJobSystem } from '../jobs/system.js'
import { Readable } from 'node:stream'
import { createGzip } from 'node:zlib'
import { maskPii, sanitizePrivacyPayload, sanitizePrivacyString } from '../utils/privacy.js'
import { resolveS3Config, uploadToS3, sanitizeS3KeySegment } from '../services/exportS3.js'

export const EXPORT_STREAM_CONFIG = {
  CHUNK_SIZE_BYTES: 512 * 1024,
  MEMORY_CEILING_BYTES: 512 * 1024 * 1024,
  SLOW_CONSUMER_RPS: 10,
} as const

export type ExportFormat = 'csv' | 'json' | 'ndjson'
export type ExportScope = 'vaults' | 'transactions' | 'analytics' | 'all'
export type JobStatus = 'pending' | 'running' | 'done' | 'failed'

export type FailureReason = 'serialization_error' | 'data_fetch_error' | 'unknown_error'

export interface DlqEntry {
  jobId: string
  jobType: string
  failureReason: FailureReason
  errorMessage: string
  attemptCount: number
  failedAt: string
  sanitisedContext: Record<string, unknown>
}

export interface DlqMetricsEvent {
  event: 'entry_added' | 'entry_requeued' | 'entry_discarded' | 'dlq_cleared'
  jobId: string
  failureReason?: FailureReason
  dlqDepth: number
  timestamp: string
}

export type DlqMetricsHook = (event: DlqMetricsEvent) => void

export interface ExportJob {
  id: string
  userId: string
  orgId?: string
  isAdmin: boolean
  targetUserId?: string
  scope: ExportScope
  format: ExportFormat
  columns?: Partial<Record<keyof ExportData, string[]>>
  status: JobStatus
  createdAt: string
  completedAt?: string
  error?: string
  result?: Buffer
  filename?: string
  s3Key?: string
  attempts: number
  maxAttempts: number
  idempotencyKey?: string
  requestHash: string
}

export interface EnqueueExportJobInput {
  userId: string
  orgId?: string
  isAdmin: boolean
  targetUserId?: string
  scope: ExportScope
  format: ExportFormat
  columns?: Partial<Record<keyof ExportData, string[]>>
  idempotencyKey?: string
  maxAttempts?: number
}

interface ExportJobRecord {
  id: string
  requester_user_id: string
  org_id?: string | null
  requester_is_admin: boolean
  target_user_id: string | null
  scope: ExportScope
  format: ExportFormat
  columns: string | null
  status: JobStatus
  created_at: string
  completed_at: string | null
  error: string | null
  result_data: Buffer | null
  filename: string | null
  s3_key: string | null
  attempts: number
  max_attempts: number
  idempotency_key: string | null
  request_hash: string
}

interface ExportJobRepository {
  create(job: Omit<ExportJob, 'id' | 'createdAt' | 'status' | 'attempts'>): Promise<ExportJob>
  get(id: string): Promise<ExportJob | undefined>
  update(job: ExportJob): Promise<ExportJob>
  findByIdempotencyKey(userId: string, idempotencyKey: string): Promise<ExportJob | undefined>
  listRecoverable(): Promise<ExportJob[]>
  reset(): Promise<void>
}

class ExportIdempotencyConflictError extends Error {
  constructor() {
    super('Idempotency key has already been used for a different export request')
    this.name = 'ExportIdempotencyConflictError'
  }
}

interface ExportSectionSchema {
  columns: Array<{ key: string; header: string }>
}

type ExportData = {
  vaults?: Array<Record<string, unknown>>
  transactions?: Array<Record<string, unknown>>
  analytics?: Array<Record<string, unknown>>
}

const CSV_UTF8_BOM = '\uFEFF'
const RETRYABLE_EXPORT_JOB_STATUSES: JobStatus[] = ['pending', 'running']
const EXPORT_SECTION_ORDER: Array<keyof ExportData> = ['vaults', 'transactions', 'analytics']
const DEFAULT_MAX_ATTEMPTS = 3

export const CSV_SCHEMAS: Record<keyof ExportData, ExportSectionSchema> = {
  vaults: {
    columns: [
      { key: 'id', header: 'id' },
      { key: 'creator', header: 'creator' },
      { key: 'amount', header: 'amount' },
      { key: 'status', header: 'status' },
      { key: 'startDate', header: 'startDate' },
      { key: 'endDate', header: 'endDate' },
      { key: 'verifier', header: 'verifier' },
      { key: 'successDestination', header: 'successDestination' },
      { key: 'failureDestination', header: 'failureDestination' },
      { key: 'createdAt', header: 'createdAt' },
    ],
  },
  transactions: {
    columns: [
      { key: 'id', header: 'id' },
      { key: 'userId', header: 'userId' },
      { key: 'vaultId', header: 'vaultId' },
      { key: 'txHash', header: 'txHash' },
      { key: 'type', header: 'type' },
      { key: 'amount', header: 'amount' },
      { key: 'assetCode', header: 'assetCode' },
      { key: 'fromAccount', header: 'fromAccount' },
      { key: 'toAccount', header: 'toAccount' },
      { key: 'memo', header: 'memo' },
      { key: 'stellarLedger', header: 'stellarLedger' },
      { key: 'stellarTimestamp', header: 'stellarTimestamp' },
      { key: 'explorerUrl', header: 'explorerUrl' },
      { key: 'createdAt', header: 'createdAt' },
    ],
  },
  analytics: {
    columns: [
      { key: 'userId', header: 'userId' },
      { key: 'totalVaults', header: 'totalVaults' },
      { key: 'activeVaults', header: 'activeVaults' },
      { key: 'completedVaults', header: 'completedVaults' },
      { key: 'totalAmount', header: 'totalAmount' },
      { key: 'exportedAt', header: 'exportedAt' },
    ],
  },
}

export const ALLOWED_COLUMNS: Record<keyof ExportData, string[]> = {
  vaults: CSV_SCHEMAS.vaults.columns.map(c => c.key),
  transactions: CSV_SCHEMAS.transactions.columns.map(c => c.key),
  analytics: CSV_SCHEMAS.analytics.columns.map(c => c.key),
}

const hashExportRequest = (input: Pick<EnqueueExportJobInput, 'targetUserId' | 'scope' | 'format' | 'columns' | 'orgId' | 'isAdmin'>): string => {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({
      targetUserId: input.targetUserId ?? null,
      scope: input.scope,
      format: input.format,
      columns: input.columns ?? null,
      orgId: input.orgId ?? null,
      isAdmin: input.isAdmin,
    }))
    .digest('hex')
}

const exportPiiValues = (job: Pick<ExportJob, 'userId' | 'targetUserId'>): string[] =>
  [job.userId, job.targetUserId].filter((value): value is string => typeof value === 'string' && value.length > 0)

const exportUserTokens = (job: Pick<ExportJob, 'userId' | 'targetUserId'>): {
  requesterUserToken: string
  targetUserToken?: string
} => ({
  requesterUserToken: maskPii(job.userId),
  ...(job.targetUserId ? { targetUserToken: maskPii(job.targetUserId) } : {}),
})

const sanitizeExportTelemetry = (
  payload: Record<string, unknown>,
  job: Pick<ExportJob, 'userId' | 'targetUserId'>,
): Record<string, unknown> => sanitizePrivacyPayload(
  {
    ...payload,
    ...exportUserTokens(job),
  },
  exportPiiValues(job),
) as Record<string, unknown>

const toExportJob = (record: ExportJobRecord): ExportJob => ({
  id: record.id,
  userId: record.requester_user_id,
  orgId: record.org_id ?? undefined,
  isAdmin: record.requester_is_admin,
  targetUserId: record.target_user_id ?? undefined,
  scope: record.scope,
  format: record.format,
  columns: record.columns ? JSON.parse(record.columns) : undefined,
  status: record.status,
  createdAt: record.created_at,
  completedAt: record.completed_at ?? undefined,
  error: record.error ?? undefined,
  result: record.result_data ?? undefined,
  filename: record.filename ?? undefined,
  s3Key: record.s3_key ?? undefined,
  attempts: record.attempts,
  maxAttempts: record.max_attempts,
  idempotencyKey: record.idempotency_key ?? undefined,
  requestHash: record.request_hash,
})

const toRecord = (job: ExportJob): ExportJobRecord => ({
  id: job.id,
  requester_user_id: job.userId,
  org_id: job.orgId ?? null,
  requester_is_admin: job.isAdmin,
  target_user_id: job.targetUserId ?? null,
  scope: job.scope,
  format: job.format,
  columns: job.columns ? JSON.stringify(job.columns) : null,
  status: job.status,
  created_at: job.createdAt,
  completed_at: job.completedAt ?? null,
  error: job.error ?? null,
  result_data: job.result ?? null,
  filename: job.filename ?? null,
  s3_key: job.s3Key ?? null,
  attempts: job.attempts,
  max_attempts: job.maxAttempts,
  idempotency_key: job.idempotencyKey ?? null,
  request_hash: job.requestHash,
})

const createInMemoryExportJobRepository = (): ExportJobRepository => {
  const jobs = new Map<string, ExportJob>()
  const idempotencyKeys = new Map<string, string>()

  return {
    async create(job) {
      const created: ExportJob = {
        ...job,
        id: crypto.randomUUID(),
        status: 'pending',
        createdAt: new Date().toISOString(),
        attempts: 0,
      }
      jobs.set(created.id, created)
      if (created.idempotencyKey) {
        idempotencyKeys.set(`${created.userId}:${created.idempotencyKey}`, created.id)
      }
      return { ...created, result: created.result ? Buffer.from(created.result) : undefined }
    },
    async get(id) {
      const job = jobs.get(id)
      if (!job) {
        return undefined
      }
      return { ...job, result: job.result ? Buffer.from(job.result) : undefined }
    },
    async update(job) {
      jobs.set(job.id, { ...job, result: job.result ? Buffer.from(job.result) : undefined })
      return { ...job, result: job.result ? Buffer.from(job.result) : undefined }
    },
    async findByIdempotencyKey(userId, idempotencyKey) {
      const jobId = idempotencyKeys.get(`${userId}:${idempotencyKey}`)
      return jobId ? this.get(jobId) : undefined
    },
    async listRecoverable() {
      return Array.from(jobs.values())
        .filter((job) => RETRYABLE_EXPORT_JOB_STATUSES.includes(job.status) && job.attempts < job.maxAttempts)
        .map((job) => ({ ...job, result: job.result ? Buffer.from(job.result) : undefined }))
    },
    async reset() {
      jobs.clear()
      idempotencyKeys.clear()
    },
  }
}

export const createKnexExportJobRepository = (db: Knex): ExportJobRepository => ({
  async create(job) {
    const insertRecord = toRecord({
      ...job,
      id: crypto.randomUUID(),
      status: 'pending',
      createdAt: new Date().toISOString(),
      attempts: 0,
    })

    const [created] = await db<ExportJobRecord>('export_jobs')
      .insert(insertRecord)
      .returning('*')

    return toExportJob(created)
  },
  async get(id) {
    const record = await db<ExportJobRecord>('export_jobs').where({ id }).first()
    return record ? toExportJob(record) : undefined
  },
  async update(job) {
    const [updated] = await db<ExportJobRecord>('export_jobs')
      .where({ id: job.id })
      .update(toRecord(job))
      .returning('*')

    return toExportJob(updated)
  },
  async findByIdempotencyKey(userId, idempotencyKey) {
    const record = await db<ExportJobRecord>('export_jobs')
      .where({ requester_user_id: userId, idempotency_key: idempotencyKey })
      .first()

    return record ? toExportJob(record) : undefined
  },
  async listRecoverable() {
    const rows = await db<ExportJobRecord>('export_jobs')
      .whereIn('status', RETRYABLE_EXPORT_JOB_STATUSES)
      .whereRaw('attempts < max_attempts')
      .orderBy('created_at', 'asc')

    return rows.map(toExportJob)
  },
  async reset() {
    await db('export_jobs').delete()
  },
})

let exportJobRepository: ExportJobRepository = createInMemoryExportJobRepository()

export const configureExportJobRepository = (repository: ExportJobRepository): void => {
  exportJobRepository = repository
}

const DEFAULT_MAX_DLQ_SIZE = 100

interface DlqRepository {
  insert(entry: DlqEntry): Promise<void>
  remove(jobId: string): Promise<DlqEntry | undefined>
  find(jobId: string): Promise<DlqEntry | undefined>
  list(): Promise<DlqEntry[]>
  depth(): Promise<number>
  clear(): Promise<number>
  reset(): Promise<void>
}

const createInMemoryDlqRepository = (maxSize = DEFAULT_MAX_DLQ_SIZE): DlqRepository => {
  let store: DlqEntry[] = []
  let cap = maxSize
  return {
    async insert(entry) {
      while (store.length >= cap) store.shift()
      store.push(entry)
    },
    async remove(jobId) {
      const index = store.findIndex(e => e.jobId === jobId)
      if (index === -1) return undefined
      const [entry] = store.splice(index, 1)
      return entry
    },
    async find(jobId) {
      return store.find(e => e.jobId === jobId)
    },
    async list() {
      return [...store].reverse()
    },
    async depth() {
      return store.length
    },
    async clear() {
      const count = store.length
      store = []
      return count
    },
    async reset() {
      store = []
      cap = maxSize
    },
  }
}

export const createKnexDlqRepository = (db: Knex): DlqRepository => ({
  async insert(entry) {
    await db('export_dlq_entries')
      .insert({
        job_id: entry.jobId,
        job_type: entry.jobType,
        failure_reason: entry.failureReason,
        error_message: entry.errorMessage,
        attempt_count: entry.attemptCount,
        failed_at: entry.failedAt,
        sanitised_context: JSON.stringify(entry.sanitisedContext),
      })
      .onConflict('job_id')
      .merge()
  },
  async remove(jobId) {
    const [row] = await db('export_dlq_entries').where({ job_id: jobId }).delete().returning('*')
    if (!row) return undefined
    return toDlqEntry(row)
  },
  async find(jobId) {
    const row = await db('export_dlq_entries').where({ job_id: jobId }).first()
    return row ? toDlqEntry(row) : undefined
  },
  async list() {
    const rows = await db('export_dlq_entries').orderBy('failed_at', 'desc')
    return rows.map(toDlqEntry)
  },
  async depth() {
    const [{ count }] = await db('export_dlq_entries').count('job_id as count')
    return Number(count)
  },
  async clear() {
    const [{ count }] = await db('export_dlq_entries').count('job_id as count')
    await db('export_dlq_entries').delete()
    return Number(count)
  },
  async reset() {
    await db('export_dlq_entries').delete()
  },
})

interface DlqEntryRecord {
  job_id: string
  job_type: string
  failure_reason: string
  error_message: string
  attempt_count: number
  failed_at: string
  sanitised_context: string
}

const toDlqEntry = (row: DlqEntryRecord): DlqEntry => ({
  jobId: row.job_id,
  jobType: row.job_type,
  failureReason: row.failure_reason as FailureReason,
  errorMessage: row.error_message,
  attemptCount: row.attempt_count,
  failedAt: typeof row.failed_at === 'string' ? row.failed_at : new Date(row.failed_at).toISOString(),
  sanitisedContext: typeof row.sanitised_context === 'string'
    ? JSON.parse(row.sanitised_context)
    : row.sanitised_context,
})

let dlqRepository: DlqRepository = createInMemoryDlqRepository()
let dlqMetricsHook: DlqMetricsHook | undefined

export const configureDlqRepository = (repository: DlqRepository): void => {
  dlqRepository = repository
}

export const configureDlq = (options?: { maxSize?: number; metricsHook?: DlqMetricsHook }): void => {
  if (options?.maxSize !== undefined) {
    dlqRepository = createInMemoryDlqRepository(Math.max(1, Math.floor(options.maxSize)))
  }
  if (options?.metricsHook !== undefined) {
    dlqMetricsHook = options.metricsHook
  }
}

const sanitiseDlqContext = (job: ExportJob): Record<string, unknown> => {
  return sanitizePrivacyPayload(
    { ...exportUserTokens(job), scope: job.scope, format: job.format, isAdmin: job.isAdmin, requestHash: job.requestHash },
    exportPiiValues(job),
  ) as Record<string, unknown>
}

const safeInvokeMetricsHook = (event: DlqMetricsEvent): void => {
  if (!dlqMetricsHook) return
  try {
    dlqMetricsHook(event)
  } catch {
    console.warn(JSON.stringify({ level: 'warn', event: 'dlq.metrics_hook_failed', timestamp: new Date().toISOString() }))
  }
}

export function createJob(params: Omit<ExportJob, 'id' | 'status' | 'createdAt' | 'attempts'>): Promise<ExportJob> {
  return exportJobRepository.create(params)
}

export function getJob(id: string): Promise<ExportJob | undefined> {
  return exportJobRepository.get(id)
}

export async function resetExportJobs(): Promise<void> {
  await exportJobRepository.reset()
}

export const getDlqEntries = (): Promise<readonly DlqEntry[]> => dlqRepository.list()

export const getDlqEntry = (jobId: string): Promise<DlqEntry | undefined> => dlqRepository.find(jobId)

export const getDlqDepth = (): Promise<number> => dlqRepository.depth()

export const requeueDlqEntry = async (jobId: string): Promise<boolean> => {
  const entry = await dlqRepository.remove(jobId)
  if (!entry) return false

  const job = await exportJobRepository.get(jobId)
  if (!job) return false

  await exportJobRepository.update({
    ...job,
    status: 'pending',
    attempts: 0,
    error: undefined,
    completedAt: undefined,
  })

  safeInvokeMetricsHook({
    event: 'entry_requeued',
    jobId,
    dlqDepth: await dlqRepository.depth(),
    timestamp: new Date().toISOString(),
  })

  return true
}

export const discardDlqEntry = async (jobId: string): Promise<boolean> => {
  const entry = await dlqRepository.remove(jobId)
  if (!entry) return false

  safeInvokeMetricsHook({
    event: 'entry_discarded',
    jobId,
    dlqDepth: await dlqRepository.depth(),
    timestamp: new Date().toISOString(),
  })

  return true
}

export const clearDlq = async (): Promise<number> => {
  const count = await dlqRepository.clear()

  safeInvokeMetricsHook({
    event: 'dlq_cleared',
    jobId: '',
    dlqDepth: 0,
    timestamp: new Date().toISOString(),
  })

  return count
}

export const resetDlq = async (): Promise<void> => {
  await dlqRepository.reset()
  dlqRepository = createInMemoryDlqRepository()
  dlqMetricsHook = undefined
}

const buildExportDataFromVaultStore = (
  scope: ExportScope,
  userId: string | undefined,
  vaultsStore: Array<Record<string, unknown>>,
): ExportData => {
  const userVaults = userId
    ? vaultsStore.filter((vault) => vault.creator === userId || vault.user_id === userId)
    : vaultsStore

  const vaults = userVaults
    .slice()
    .sort((left, right) => String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? '')))
    .map((vault) => ({
      id: vault.id,
      creator: vault.creator ?? vault.user_id,
      amount: vault.amount,
      status: vault.status,
      startDate: vault.startDate ?? vault.start_date ?? '',
      endDate: vault.endDate ?? vault.end_date ?? '',
      verifier: vault.verifier ?? '',
      successDestination: vault.successDestination ?? vault.success_destination ?? '',
      failureDestination: vault.failureDestination ?? vault.failure_destination ?? '',
      createdAt: vault.createdAt ?? vault.created_at ?? '',
    }))

  const transactions = vaults.map((vault) => ({
    id: `synthetic-${vault.id}`,
    userId: userId ?? 'all',
    vaultId: vault.id,
    txHash: '',
    type: 'deposit',
    amount: vault.amount,
    assetCode: 'XLM',
    fromAccount: '',
    toAccount: '',
    memo: '',
    stellarLedger: '',
    stellarTimestamp: vault.createdAt,
    explorerUrl: '',
    createdAt: vault.createdAt,
  }))

  const analytics = [
    {
      userId: userId ?? 'all',
      totalVaults: vaults.length,
      activeVaults: vaults.filter((vault) => vault.status === 'active').length,
      completedVaults: vaults.filter((vault) => vault.status === 'completed').length,
      totalAmount: vaults.reduce((sum, vault) => sum + Number(vault.amount ?? 0), 0),
      exportedAt: new Date().toISOString(),
    },
  ]

  if (scope === 'vaults') {
    return { vaults }
  }
  if (scope === 'transactions') {
    return { transactions }
  }
  if (scope === 'analytics') {
    return { analytics }
  }

  return { vaults, transactions, analytics }
}

const buildExportDataFromDatabase = async (
  scope: ExportScope,
  userId: string | undefined,
): Promise<ExportData> => {
  const { db } = await import('../db/index.js')

  const vaultQuery = db('vaults')
    .select(
      'id',
      'creator',
      'status',
      'start_date as startDate',
      'end_date as endDate',
      'verifier',
      'success_destination as successDestination',
      'failure_destination as failureDestination',
      'created_at as createdAt',
      db.raw('amount::text as amount'),
    )
    .orderBy('created_at', 'asc')

  if (userId) {
    vaultQuery.where((builder) => {
      builder.where('creator', userId).orWhere('user_id', userId)
    })
  }

  const vaults = await vaultQuery

  const transactionsQuery = db('transactions')
    .select(
      'id',
      'user_id as userId',
      'vault_id as vaultId',
      'tx_hash as txHash',
      'type',
      'asset_code as assetCode',
      'from_account as fromAccount',
      'to_account as toAccount',
      'memo',
      'stellar_ledger as stellarLedger',
      'stellar_timestamp as stellarTimestamp',
      'explorer_url as explorerUrl',
      'created_at as createdAt',
      db.raw('amount::text as amount'),
    )
    .orderBy('created_at', 'asc')

  if (userId) {
    transactionsQuery.where('user_id', userId)
  }

  const transactions = await transactionsQuery

  const analytics = [
    {
      userId: userId ?? 'all',
      totalVaults: vaults.length,
      activeVaults: vaults.filter((vault) => vault.status === 'active').length,
      completedVaults: vaults.filter((vault) => vault.status === 'completed').length,
      totalAmount: vaults.reduce((sum, vault) => sum + Number(vault.amount ?? 0), 0),
      exportedAt: new Date().toISOString(),
    },
  ]

  if (scope === 'vaults') {
    return { vaults }
  }
  if (scope === 'transactions') {
    return { transactions }
  }
  if (scope === 'analytics') {
    return { analytics }
  }

  return { vaults, transactions, analytics }
}

function ndjsonGzipReadable(data: ExportData): Readable {
  const generator = async function* () {
    for (const sectionName of EXPORT_SECTION_ORDER) {
      const rows = data[sectionName]
      if (!rows) continue
      for (const row of rows) {
        yield JSON.stringify(row) + '\n'
      }
    }
  }
  const source = Readable.from(generator())
  return source.pipe(createGzip())
}

const csvCellOptions = {
  cast: { string: (value: string) => (value && /^[=+\-@\t\r]/.test(value) ? `'${value}` : value) },
}

/**
 * Creates a backpressure-aware export stream for formats that can be emitted
 * record by record. The generator yields one bounded chunk per row, so S3
 * uploads and disconnected HTTP consumers do not require a second complete
 * copy of the export in memory.
 */
export function createStreamingExportReadable(
  data: ExportData,
  format: Exclude<ExportFormat, 'json'>,
  columns?: Partial<Record<keyof ExportData, string[]>>,
): { readable: Readable; filename: string } {
  const filteredData = filterExportData(data, columns)
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-')

  if (format === 'ndjson') {
    return {
      readable: ndjsonGzipReadable(filteredData),
      filename: `export-${timestamp}.ndjson.gz`,
    }
  }

  const generator = async function* () {
    yield CSV_UTF8_BOM
    for (const sectionName of EXPORT_SECTION_ORDER) {
      const rows = filteredData[sectionName]
      if (!rows || rows.length === 0) continue

      const schema = filterCsvSchema(CSV_SCHEMAS[sectionName], columns?.[sectionName])
      yield `# ${sectionName.toUpperCase()}\n`
      for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index]
        yield csvStringify([row], {
          ...csvCellOptions,
          header: index === 0,
          columns: schema.columns,
        })
      }
      yield '\n'
    }
  }

  return {
    readable: Readable.from(generator(), {
      highWaterMark: EXPORT_STREAM_CONFIG.CHUNK_SIZE_BYTES,
    }),
    filename: `export-${timestamp}.csv`,
  }
}

function filterExportData(
  data: ExportData,
  columns?: Partial<Record<keyof ExportData, string[]>>,
): ExportData {
  const result: ExportData = {}

  for (const sectionName of EXPORT_SECTION_ORDER) {
    const rows = data[sectionName]
    if (!rows) continue

    const allowedColumns = columns?.[sectionName]
    if (!allowedColumns) {
      result[sectionName] = rows
      continue
    }

    result[sectionName] = rows.map(row => {
      const filteredRow: Record<string, unknown> = {}
      for (const col of allowedColumns) {
        if (col in row) {
          filteredRow[col] = row[col]
        }
      }
      return filteredRow
    })
  }

  return result
}

function filterCsvSchema(
  schema: ExportSectionSchema,
  allowedColumns?: string[],
): ExportSectionSchema {
  if (!allowedColumns) return schema
  return {
    columns: schema.columns.filter(col => allowedColumns.includes(col.key)),
  }
}

export function serializeExportData(
  data: ExportData,
  format: ExportFormat,
  columns?: Partial<Record<keyof ExportData, string[]>>,
): { buffer?: Buffer; filename: string; readable?: Readable } {
  const filteredData = filterExportData(data, columns)
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-')

  if (format === 'json') {
    return {
      buffer: Buffer.from(JSON.stringify(filteredData, null, 2), 'utf8'),
      filename: `export-${timestamp}.json`,
    }
  }

  if (format === 'ndjson') {
    // Local (non-S3) storage uses the compatibility buffer serializer. NDJSON is
    // gzip-compressed only on the object-store streaming path
    // (createStreamingExportReadable); here we emit plain newline-delimited JSON
    // so the completed job always carries a downloadable result.
    const lines: string[] = []
    for (const sectionName of EXPORT_SECTION_ORDER) {
      const rows = filteredData[sectionName]
      if (!rows) continue
      for (const row of rows) {
        lines.push(JSON.stringify(row))
      }
    }
    return {
      buffer: Buffer.from(lines.length > 0 ? `${lines.join('\n')}\n` : '', 'utf8'),
      filename: `export-${timestamp}.ndjson`,
    }
  }

  const parts: string[] = [CSV_UTF8_BOM]

  for (const sectionName of EXPORT_SECTION_ORDER) {
    const rows = filteredData[sectionName]
    const schema = CSV_SCHEMAS[sectionName]
    if (!rows || rows.length === 0) continue

    const filteredSchema = filterCsvSchema(schema, columns?.[sectionName])

    parts.push(`# ${sectionName.toUpperCase()}\n`)
    parts.push(
      csvStringify(rows, {
        header: true,
        columns: filteredSchema.columns,
        cast: { string: (value) => (value && /^[=+\-@\t\r]/.test(value) ? `'${value}` : value) },
      }),
    )
    parts.push('\n')
  }

  return {
    buffer: Buffer.from(parts.join(''), 'utf8'),
    filename: `export-${timestamp}.csv`,
  }
}

export const enqueueExportJob = async (
  jobSystem: BackgroundJobSystem,
  input: EnqueueExportJobInput,
): Promise<ExportJob> => {
  const requestHash = hashExportRequest(input)
  const maxAttempts = Math.max(1, Math.floor(input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS))

  if (input.idempotencyKey) {
    const existing = await exportJobRepository.findByIdempotencyKey(input.userId, input.idempotencyKey)
    if (existing) {
      if (existing.requestHash !== requestHash) {
        throw new ExportIdempotencyConflictError()
      }
      return existing
    }
  }

  const created = await exportJobRepository.create({
    userId: input.userId,
    orgId: input.orgId,
    isAdmin: input.isAdmin,
    targetUserId: input.targetUserId,
    scope: input.scope,
    format: input.format,
    result: undefined,
    filename: undefined,
    completedAt: undefined,
    error: undefined,
    maxAttempts,
    idempotencyKey: input.idempotencyKey,
    requestHash,
  })

  jobSystem.enqueue('export.generate', { exportJobId: created.id }, { maxAttempts })
  return created
}

export async function processJob(
  jobId: string,
  vaultsStore?: Array<Record<string, unknown>>,
  attempt?: number,
): Promise<void> {
  const job = await exportJobRepository.get(jobId)
  if (!job || job.status === 'done') {
    return
  }

  const nextAttempt = attempt ?? job.attempts + 1

  await exportJobRepository.update({
    ...job,
    status: 'running',
    attempts: nextAttempt,
    error: undefined,
    completedAt: undefined,
  })

  let _stage: 'data_fetch' | 'serialization' | undefined
  try {
    const scopedUserId = job.isAdmin ? job.targetUserId : job.userId
    _stage = 'data_fetch'
    const data = vaultsStore
      ? buildExportDataFromVaultStore(job.scope, scopedUserId, vaultsStore)
      : await buildExportDataFromDatabase(job.scope, scopedUserId)
    const s3Config = resolveS3Config()
    _stage = 'serialization'
    const streamed = s3Config && job.format !== 'json'
      ? createStreamingExportReadable(data, job.format, job.columns)
      : undefined
    const serialized = streamed
      ? { filename: streamed.filename, readable: streamed.readable }
      : serializeExportData(data, job.format, job.columns)
    const { buffer, filename, readable } = serialized
    _stage = undefined

    let s3Key: string | undefined
    if (s3Config) {
      const safeJobId = sanitizeS3KeySegment(job.id)
      const safeFilename = sanitizeS3KeySegment(filename ?? `export-${job.id}`)
      const key = `exports/${safeJobId}/${safeFilename}`
      const contentType = job.format === 'csv'
        ? 'text/csv; charset=utf-8'
        : job.format === 'json'
        ? 'application/json; charset=utf-8'
        : 'application/x-ndjson'
      if (readable) {
        await uploadToS3(s3Config, key, readable, contentType)
      } else if (buffer) {
        await uploadToS3(s3Config, key, buffer, contentType)
      }
      s3Key = key
    }
    await exportJobRepository.update({
      ...job,
      status: 'done',
      attempts: nextAttempt,
      completedAt: new Date().toISOString(),
      error: undefined,
      result: buffer,
      filename,
      s3Key,
    })
    console.info(
      JSON.stringify(sanitizeExportTelemetry({
        level: 'info',
        event: 'exports.job_completed',
        jobId: job.id,
        format: job.format,
        scope: job.scope,
        attempt: nextAttempt,
        bytes: job.format === 'ndjson' ? undefined : buffer?.length,
        s3: s3Key ? true : false,
        completedAt: new Date().toISOString(),
      }, job)),
    )
    return
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const sanitizedMessage = sanitizePrivacyString(message, exportPiiValues(job))
    const retryable = nextAttempt < job.maxAttempts

    const updatedJob: ExportJob = {
      ...job,
      status: retryable ? 'pending' : 'failed',
      attempts: nextAttempt,
      completedAt: retryable ? undefined : new Date().toISOString(),
      error: sanitizedMessage,
      result: undefined,
      filename: undefined,
    }

    await exportJobRepository.update(updatedJob)

    console.error(
      JSON.stringify(sanitizeExportTelemetry({
        level: 'error',
        event: 'exports.job_failed',
        jobId: job.id,
        format: job.format,
        scope: job.scope,
        attempt: nextAttempt,
        retryable,
        error: message,
      }, job)),
    )

    if (!retryable) {
      const failureReason: FailureReason = (() => {
        if (_stage === 'data_fetch') return 'data_fetch_error'
        if (_stage === 'serialization') return 'serialization_error'
        return 'unknown_error'
      })()

      const entry: DlqEntry = {
        jobId: job.id,
        jobType: `${job.scope}:${job.format}`,
        failureReason,
        errorMessage: sanitizedMessage,
        attemptCount: nextAttempt,
        failedAt: new Date().toISOString(),
        sanitisedContext: sanitiseDlqContext(job),
      }

      await dlqRepository.insert(entry)

      safeInvokeMetricsHook({
        event: 'entry_added',
        jobId: entry.jobId,
        failureReason: entry.failureReason,
        dlqDepth: await dlqRepository.depth(),
        timestamp: entry.failedAt,
      })
    }

    const sanitizedError = new Error(sanitizedMessage)
    sanitizedError.name = error instanceof Error ? error.name : 'Error'
    throw sanitizedError
  }
}

export const recoverPendingExportJobs = async (jobSystem: BackgroundJobSystem): Promise<number> => {
  const recoverableJobs = await exportJobRepository.listRecoverable()

  for (const job of recoverableJobs) {
    jobSystem.enqueue(
      'export.generate',
      { exportJobId: job.id },
      { maxAttempts: Math.max(1, job.maxAttempts - job.attempts) },
    )
  }

  return recoverableJobs.length
}

export const isExportIdempotencyConflictError = (error: unknown): error is ExportIdempotencyConflictError => {
  return error instanceof ExportIdempotencyConflictError
}

/*
// ---------------------------------------------------------------------------
// Legacy duplicate DLQ implementation
// ---------------------------------------------------------------------------

const DEFAULT_MAX_DLQ_SIZE = 100

/** Produce a short opaque token from a raw user ID (no PII in output). * /
const toOpaqueToken = (raw: string): string =>
  crypto.createHash('sha256').update(raw).digest('hex').slice(0, 8)

const classifyError = (error: unknown): FailureReason => {
  if (!(error instanceof Error)) return 'unknown_error'
  const msg = error.message.toLowerCase()
  if (msg.includes('serial') || msg.includes('csv') || msg.includes('json')) return 'serialization_error'
  if (msg.includes('fetch') || msg.includes('query') || msg.includes('database') || msg.includes('db')) return 'data_fetch_error'
  return 'unknown_error'
}

// In-memory DLQ store — ordered insertion (oldest first).
const dlqStore: DlqEntry[] = []
let dlqMaxSize = DEFAULT_MAX_DLQ_SIZE
let dlqMetricsHook: MetricsHook | undefined

const fireDlqHook = (event: DlqMetricsEvent): void => {
  if (!dlqMetricsHook) return
  try {
    dlqMetricsHook(event)
  } catch (hookError) {
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'exports.dlq_hook_error',
        error: hookError instanceof Error ? hookError.message : String(hookError),
        timestamp: new Date().toISOString(),
      }),
    )
  }
}

/**
 * Configure the DLQ metrics hook and optional max size.
 * Call once at startup (or in tests before exercising the DLQ).
 * /
export const configureDlq = (opts: { metricsHook?: MetricsHook; maxDlqSize?: number } = {}): void => {
  if (opts.metricsHook !== undefined) dlqMetricsHook = opts.metricsHook
  if (opts.maxDlqSize !== undefined) dlqMaxSize = Math.max(1, opts.maxDlqSize)
}

/** Reset the DLQ state (used in tests). * /
export const resetDlq = (): void => {
  dlqStore.length = 0
  dlqMetricsHook = undefined
  dlqMaxSize = DEFAULT_MAX_DLQ_SIZE
}

/** Add a job to the DLQ after permanent failure. Called internally by processJob. * /
export const addToDlq = (job: ExportJob, error: unknown): void => {
  try {
    const failureReason = classifyError(error)
    const entry: DlqEntry = {
      jobId: job.id,
      jobType: `${job.scope}:${job.format}`,
      failureReason,
      errorMessage: error instanceof Error ? error.message : String(error),
      attemptCount: job.attempts,
      failedAt: new Date().toISOString(),
      sanitisedContext: {
        userToken: toOpaqueToken(job.userId),
        targetUserToken: job.targetUserId ? toOpaqueToken(job.targetUserId) : undefined,
        scope: job.scope,
        format: job.format,
      },
    }

    // Enforce cap — evict oldest entry if at max.
    if (dlqStore.length >= dlqMaxSize) {
      dlqStore.shift()
    }
    dlqStore.push(entry)

    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'exports.dlq_entry_added',
        jobId: entry.jobId,
        failureReason: entry.failureReason,
        errorMessage: entry.errorMessage,
        attemptCount: entry.attemptCount,
        dlqDepth: dlqStore.length,
        timestamp: new Date().toISOString(),
      }),
    )

    fireDlqHook({
      event: 'dlq.entry_added',
      jobId: entry.jobId,
      failureReason: entry.failureReason,
      dlqDepth: dlqStore.length,
      timestamp: new Date().toISOString(),
    })
  } catch (storageError) {
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'exports.dlq_storage_error',
        jobId: job.id,
        error: storageError instanceof Error ? storageError.message : String(storageError),
        timestamp: new Date().toISOString(),
      }),
    )
  }
}

/** Returns a read-only snapshot of all DLQ entries, newest-first. * /
export const getDlqEntries = (): DlqEntry[] => [...dlqStore].reverse()

/** Returns the DLQ entry for jobId, or undefined. * /
export const getDlqEntry = (jobId: string): DlqEntry | undefined =>
  dlqStore.find((e) => e.jobId === jobId)

/** Returns the current number of entries in the DLQ. * /
export const getDlqDepth = (): number => dlqStore.length

/**
 * Re-queue a DLQ entry — removes from DLQ and re-creates the ExportJob as pending.
 * Returns true on success, false if jobId not found.
 * /
export const requeueDlqEntry = async (jobId: string): Promise<boolean> => {
  const idx = dlqStore.findIndex((e) => e.jobId === jobId)
  if (idx === -1) return false

  const entry = dlqStore[idx]
  dlqStore.splice(idx, 1)

  // Re-create the job with reset attempts — restore original userId from context is not
  // possible (it was hashed), so we create a minimal placeholder job that is processable.
  // In practice callers hold a reference to the original ExportJob before it was DLQ'd.
  await exportJobRepository.create({
    userId: entry.sanitisedContext.userToken,
    isAdmin: false,
    targetUserId: entry.sanitisedContext.targetUserToken,
    scope: entry.sanitisedContext.scope,
    format: entry.sanitisedContext.format,
    result: undefined,
    filename: undefined,
    completedAt: undefined,
    error: undefined,
    maxAttempts: 3,
    idempotencyKey: undefined,
    requestHash: `requeued-${jobId}`,
  })

  console.info(
    JSON.stringify({
      level: 'info',
      event: 'exports.dlq_entry_requeued',
      jobId,
      dlqDepth: dlqStore.length,
      timestamp: new Date().toISOString(),
    }),
  )

  fireDlqHook({
    event: 'dlq.entry_requeued',
    jobId,
    dlqDepth: dlqStore.length,
    timestamp: new Date().toISOString(),
  })

  return true
}

/**
 * Permanently discard a DLQ entry.
 * Returns true on success, false if jobId not found.
 * /
export const discardDlqEntry = (jobId: string): boolean => {
  const idx = dlqStore.findIndex((e) => e.jobId === jobId)
  if (idx === -1) return false

  dlqStore.splice(idx, 1)

  console.info(
    JSON.stringify({
      level: 'info',
      event: 'exports.dlq_entry_discarded',
      jobId,
      dlqDepth: dlqStore.length,
      timestamp: new Date().toISOString(),
    }),
  )

  fireDlqHook({
    event: 'dlq.entry_discarded',
    jobId,
    dlqDepth: dlqStore.length,
    timestamp: new Date().toISOString(),
  })

  return true
}

/**
 * Remove all entries from the DLQ.
 * Returns the count of removed entries.
 * /
export const clearDlq = (): number => {
  const count = dlqStore.length
  dlqStore.length = 0

  console.info(
    JSON.stringify({
      level: 'info',
      event: 'exports.dlq_cleared',
      count,
      dlqDepth: 0,
      timestamp: new Date().toISOString(),
    }),
  )

  fireDlqHook({
    event: 'dlq.cleared',
    jobId: '',
    dlqDepth: 0,
    timestamp: new Date().toISOString(),
  })

  return count
}
*/
