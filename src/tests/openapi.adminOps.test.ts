import { describe, it, expect } from '@jest/globals'
import { generateOpenApiSpec } from '../docs/openapi-generator.js'

type Operation = {
  operationId?: string
  summary?: string
  description?: string
  tags?: string[]
  security?: Array<Record<string, unknown>>
  parameters?: Array<{ name: string; in: string; required?: boolean }>
  responses?: Record<string, unknown>
  requestBody?: unknown
}

const spec = generateOpenApiSpec() as {
  paths: Record<string, Record<string, Operation>>
  components: { schemas: Record<string, unknown> }
}

const expectedOperations: Array<{
  path: string
  method: string
  operationId: string
}> = [
  {
    path: '/api/admin/horizon/listener',
    method: 'get',
    operationId: 'adminGetHorizonListenerStatus',
  },
  {
    path: '/api/admin/horizon/listener/reset-cursor',
    method: 'post',
    operationId: 'adminResetHorizonListenerCursor',
  },
  {
    path: '/api/admin/transaction-etl/drift-report',
    method: 'get',
    operationId: 'adminGetTransactionEtlDriftReport',
  },
  {
    path: '/api/admin/vaults/{id}/auto-repair',
    method: 'post',
    operationId: 'adminAutoRepairVault',
  },
  {
    path: '/api/admin/db/slow-queries',
    method: 'get',
    operationId: 'adminGetDbSlowQueries',
  },
  {
    path: '/api/admin/abuse/category-counts',
    method: 'get',
    operationId: 'adminGetAbuseCategoryCounts',
  },
  {
    path: '/api/admin/embeddings/drift',
    method: 'get',
    operationId: 'adminGetEmbeddingDrift',
  },
  {
    path: '/api/admin/embeddings/reembed',
    method: 'post',
    operationId: 'adminTriggerEmbeddingReembed',
  },
  {
    path: '/api/admin/backfills',
    method: 'get',
    operationId: 'adminListBackfills',
  },
  {
    path: '/api/admin/backfills/{name}/pause',
    method: 'post',
    operationId: 'adminPauseBackfill',
  },
  {
    path: '/api/admin/backfills/{name}/resume',
    method: 'post',
    operationId: 'adminResumeBackfill',
  },
]

const destructiveOperations: Array<{
  path: string
  method: string
}> = [
  { path: '/api/admin/horizon/listener/reset-cursor', method: 'post' },
  { path: '/api/admin/vaults/{id}/auto-repair', method: 'post' },
  { path: '/api/admin/embeddings/reembed', method: 'post' },
  { path: '/api/admin/backfills/{name}/pause', method: 'post' },
  { path: '/api/admin/backfills/{name}/resume', method: 'post' },
]

describe('OpenAPI admin operations paths', () => {
  it.each(expectedOperations)('documents $method $path under Admin Operations', ({ path, method, operationId }) => {
    const operation = spec.paths[path]?.[method]

    expect(operation).toBeDefined()
    expect(operation.operationId).toBe(operationId)
    expect(operation.tags).toContain('Admin Operations')
    expect(operation.security).toEqual([{ bearerAuth: [] }])
    expect(operation.responses?.['401']).toBeDefined()
    expect(operation.responses?.['403']).toBeDefined()
  })

  it.each(destructiveOperations)('documents requestBody and audit logging on $method $path', ({ path, method }) => {
    const operation = spec.paths[path]?.[method]

    expect(operation?.requestBody).toBeDefined()
    expect(operation?.description?.toLowerCase()).toContain('audit log')
  })

  it('registers the admin operations component schemas', () => {
    expect(Object.keys(spec.components.schemas)).toEqual(
      expect.arrayContaining([
        'HorizonCheckpoint',
        'HorizonListenerStatusResponse',
        'HorizonResetCursorRequest',
        'HorizonResetCursorResponse',
        'DriftedVault',
        'TransactionEtlDriftReport',
        'VaultAutoRepairResponse',
        'SlowQueryEntry',
        'SlowQueriesResponse',
        'AbuseCategoryCountsResponse',
        'EmbeddingVersionCount',
        'EmbeddingDriftReport',
        'EmbeddingReembedRequest',
        'EmbeddingReembedResponse',
        'BackfillProgressSnapshot',
        'BackfillListResponse',
        'BackfillStateChangeResponse',
      ]),
    )
  })
})
