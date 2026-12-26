import { describe, expect, it } from '@jest/globals'
import { generateOpenApiSpec } from '../docs/openapi-generator.js'

describe('OpenAPI missing operations', () => {
  const spec = generateOpenApiSpec()
  const paths = spec.paths ?? {}

  it('registers all seven previously missing operations', () => {
    const expected: Array<[string, 'get' | 'post']> = [
      ['/api/health/deep', 'get'],
      ['/api/health/security', 'get'],
      ['/api/metrics', 'get'],
      ['/api/jobs/depth', 'get'],
      ['/api/jobs/sweep', 'post'],
      ['/api/jobs/{id}/retry', 'post'],
      ['/api/analytics/overview', 'get'],
    ]

    for (const [path, method] of expected) {
      expect(paths[path]).toBeDefined()
      expect(paths[path]?.[method]).toBeDefined()
    }
  })

  it('secures /api/metrics with metricsAuth and not bearerAuth, returning text/plain', () => {
    const metricsOp = paths['/api/metrics']?.get
    expect(metricsOp).toBeDefined()
    expect(metricsOp?.security).toEqual([{ metricsAuth: [] }])
    expect(metricsOp?.security).not.toContainEqual({ bearerAuth: [] })
    expect(metricsOp?.responses?.['200']?.content?.['text/plain']).toBeDefined()
  })

  it('documents 401 and 403 on admin-only job routes', () => {
    const adminJobOps = [
      paths['/api/jobs/depth']?.get,
      paths['/api/jobs/sweep']?.post,
      paths['/api/jobs/{id}/retry']?.post,
    ]
    for (const op of adminJobOps) {
      expect(op?.security).toEqual([{ bearerAuth: [] }])
      expect(op?.responses?.['401']).toBeDefined()
      expect(op?.responses?.['403']).toBeDefined()
    }
  })

  it('documents degraded and error statuses on /api/health/deep', () => {
    const deepOp = paths['/api/health/deep']?.get
    expect(deepOp?.responses?.['200']).toBeDefined()
    expect(deepOp?.responses?.['207']).toBeDefined()
    expect(deepOp?.responses?.['503']).toBeDefined()
  })
})
