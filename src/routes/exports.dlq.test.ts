import crypto from 'node:crypto'
import { Buffer } from 'node:buffer'
import { describe, expect, it, beforeEach, afterAll, jest } from '@jest/globals'
import type { Request, Response } from 'express'
import { createJob, processJob, resetDlq, resetExportJobs, getDlqDepth } from '../services/exportQueue.js'
import { setAuditLogWriterForTests } from '../lib/audit-logs.js'
import { initEnv, _resetEnvForTesting } from '../config/index.js'
import { resetS3ClientFactory, setS3ClientFactory } from '../services/exportS3.js'
import type { S3Client } from '@aws-sdk/client-s3'
import { URL } from 'node:url'

process.env.DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://user:pass@127.0.0.1:1/db'

const mockSignDownloadToken = jest.fn()

jest.mock('../middleware/auth.js', () => ({
  authenticate: (_req: Request, _res: Response, next: () => void) => next(),
  requireAdmin: (req: any, res: any, next: () => void) => {
    if (req.user?.role !== 'ADMIN') {
      res.status(403).json({ error: 'Admin access required' })
      return
    }
    next()
  },
  verifyDownloadToken: () => null,
  signDownloadToken: mockSignDownloadToken,
}))

let createExportRouter: typeof import('./exports.js').createExportRouter

type MockResponse = {
  status: (statusCode: number) => MockResponse
  json: (body: unknown) => MockResponse
  setHeader: (name: string, value: string | number) => MockResponse
  send: (body: unknown) => MockResponse
  statusCode?: number
  jsonBody?: unknown
  headers: Record<string, string | number>
}

const createMockResponse = (): MockResponse => {
  const response: MockResponse = {
    headers: {},
    status(statusCode: number) {
      response.statusCode = statusCode
      return response
    },
    json(body: unknown) {
      response.jsonBody = body
      return response
    },
    setHeader(name: string, value: string | number) {
      response.headers[name] = value
      return response
    },
    send(body: unknown) {
      ;(response as any).sentBody = body
      return response
    },
  }
  return response
}

const createMockJobSystem = () => ({
  enqueue: jest.fn(() => ({ id: crypto.randomUUID(), type: 'export.generate', runAt: new Date().toISOString(), maxAttempts: 3 })),
})

const getRouteHandler = (path: string, method: 'post' | 'get', jobSystem = createMockJobSystem()) => {
  const router = createExportRouter(jobSystem as never)
  const layer = router.stack.find(
    (entry) => (entry.route as { path?: string; methods?: Record<string, boolean> } | undefined)?.path === path
      && Boolean((entry.route as { methods?: Record<string, boolean> } | undefined)?.methods?.[method]),
  )
  if (!layer?.route?.stack?.length) throw new Error(`Route handler not found for ${method.toUpperCase()} ${path}`)
  return { jobSystem, handle: layer.route.stack[layer.route.stack.length - 1].handle as (req: Request, res: Response) => Promise<void> | void }
}

const createFailingS3Client = (): S3Client => ({
  send: jest.fn().mockRejectedValue(new Error('S3 upload failed')),
  config: {
    requestHandler: { metadata: { handlerProtocol: 'h2' } },
    endpointProvider: jest.fn().mockResolvedValue({ url: new URL('https://s3.us-east-1.amazonaws.com') }),
    region: async () => 'us-east-1',
    credentials: async () => ({ accessKeyId: 'test-key', secretAccessKey: 'test-secret' }),
    signerConstructor: jest.fn(),
    systemClockOffset: 0,
  },
  middlewareStack: { clone: jest.fn().mockReturnThis(), use: jest.fn(), concat: jest.fn(), applyToStack: jest.fn(), identify: jest.fn(), identifyOnResolve: jest.fn(), resolve: jest.fn(), addRelativeTo: jest.fn() },
} as unknown as S3Client)

const createFailedJob = async () => {
  process.env.EXPORT_S3_BUCKET = 'dlq-test-bucket'
  process.env.EXPORT_S3_REGION = 'us-east-1'
  setS3ClientFactory(() => createFailingS3Client())
  const job = await createJob({ userId: 'user-1', isAdmin: false, scope: 'vaults' as any, format: 'json' as any, maxAttempts: 1, requestHash: `hash-${Date.now()}` })
  try { await processJob(job.id, [{ id: 'vault-1', creator: 'user-1', amount: '100', status: 'active', createdAt: '2030-01-01T00:00:00.000Z' }]) } catch {}
  return job
}

describe('Export DLQ admin routes', () => {
  beforeEach(async () => {
    if (!createExportRouter) createExportRouter = (await import('./exports.js')).createExportRouter
    _resetEnvForTesting(); initEnv(); await resetExportJobs(); await resetDlq(); jest.restoreAllMocks(); resetS3ClientFactory()
    setAuditLogWriterForTests(async (entry: any) => ({ id: 'audit-test', created_at: new Date().toISOString(), ...entry }))
  })
  afterAll(async () => { await resetExportJobs(); await resetDlq(); setAuditLogWriterForTests(null) })

  it('returns 403 for non-admin DLQ list', async () => {
    const { handle } = getRouteHandler('/admin/dlq', 'get')
    const res = createMockResponse()
    await handle({ query: {}, user: { userId: 'u1', role: 'USER' } } as any, res as any)
    expect(res.statusCode).toBe(403)
  })

  it('lists DLQ entries with depth and no payload/PII', async () => {
    const job = await createFailedJob()
    const { handle } = getRouteHandler('/admin/dlq', 'get')
    const res = createMockResponse()
    await handle({ query: { limit: '10' }, user: { userId: 'admin-1', role: 'ADMIN' } } as any, res as any)
    expect(res.statusCode).toBeUndefined() // default 200
    const body = res.jsonBody as any
    expect(body.depth).toBe(1)
    expect(body.entries).toHaveLength(1)
    expect(body.entries[0].jobId).toBe(job.id)
    expect(body.entries[0].userToken).toBeDefined()
    expect(JSON.stringify(body)).not.toContain('user-1')
    expect(JSON.stringify(body)).not.toContain('result')
  })

  it('requeues a known DLQ entry and enqueues export.generate', async () => {
    const job = await createFailedJob()
    const jobSystem = createMockJobSystem()
    const { handle } = getRouteHandler('/admin/dlq/:jobId/requeue', 'post', jobSystem)
    const res = createMockResponse()
    await handle({ params: { jobId: job.id }, user: { userId: 'admin-1', role: 'ADMIN' } } as any, res as any)
    expect(res.statusCode).toBe(202)
    expect((res.jsonBody as any).jobId).toBe(job.id)
    expect(jobSystem.enqueue).toHaveBeenCalledWith('export.generate', { exportJobId: job.id }, { maxAttempts: 1 })
    expect(await getDlqDepth()).toBe(0)
  })

  it('returns 404 for unknown DLQ id', async () => {
    const { handle } = getRouteHandler('/admin/dlq/:jobId/requeue', 'post')
    const res = createMockResponse()
    await handle({ params: { jobId: 'missing' }, user: { userId: 'admin-1', role: 'ADMIN' } } as any, res as any)
    expect(res.statusCode).toBe(404)
  })
})
