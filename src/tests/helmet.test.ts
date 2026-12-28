import { describe, it, expect } from '@jest/globals'
import request from 'supertest'
import { app } from '../app.js'
import { createHealthRouter } from '../routes/health.js'
import { notFound } from '../middleware/notFound.js'
import type { BackgroundJobSystem } from '../jobs/system.js'

const jobSystem = {
  getMetrics: () => ({
    running: true,
    queueDepth: 0,
    activeJobs: 0,
    totals: { enqueued: 0, completed: 0, failed: 0 },
  }),
} as unknown as BackgroundJobSystem

app.use('/api/health', createHealthRouter(jobSystem))
app.use(notFound)

const getHeaders = async (path: string, status: number) => {
  const response = await request(app).get(path).expect(status)
  return response.headers
}

describe('Helmet security headers on GET /api/health', () => {
  it('sets Content-Security-Policy directives', async () => {
    const headers = await getHeaders('/api/health', 200)
    const directives = (headers['content-security-policy'] ?? '')
      .split(';')
      .map((directive) => directive.trim())

    expect(directives).toContain("default-src 'none'")
    expect(directives).toContain("frame-ancestors 'none'")
  })

  it('sets Cross-Origin-Resource-Policy to same-site', async () => {
    const headers = await getHeaders('/api/health', 200)
    expect(headers['cross-origin-resource-policy']).toBe('same-site')
  })

  it('sets Referrer-Policy to no-referrer', async () => {
    const headers = await getHeaders('/api/health', 200)
    expect(headers['referrer-policy']).toBe('no-referrer')
  })

  it('sets Strict-Transport-Security to one year with includeSubDomains', async () => {
    const headers = await getHeaders('/api/health', 200)
    expect(headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains')
  })

  it('omits X-Powered-By', async () => {
    const headers = await getHeaders('/api/health', 200)
    expect(headers['x-powered-by']).toBeUndefined()
  })
})

describe('Helmet security headers on notFound 404 responses', () => {
  it('sets Content-Security-Policy directives', async () => {
    const headers = await getHeaders('/helmet-header-test-not-found', 404)
    const directives = (headers['content-security-policy'] ?? '')
      .split(';')
      .map((directive) => directive.trim())

    expect(directives).toContain("default-src 'none'")
    expect(directives).toContain("frame-ancestors 'none'")
  })

  it('sets Cross-Origin-Resource-Policy to same-site', async () => {
    const headers = await getHeaders('/helmet-header-test-not-found', 404)
    expect(headers['cross-origin-resource-policy']).toBe('same-site')
  })

  it('sets Referrer-Policy to no-referrer', async () => {
    const headers = await getHeaders('/helmet-header-test-not-found', 404)
    expect(headers['referrer-policy']).toBe('no-referrer')
  })

  it('sets Strict-Transport-Security to one year with includeSubDomains', async () => {
    const headers = await getHeaders('/helmet-header-test-not-found', 404)
    expect(headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains')
  })

  it('omits X-Powered-By', async () => {
    const headers = await getHeaders('/helmet-header-test-not-found', 404)
    expect(headers['x-powered-by']).toBeUndefined()
  })
})
