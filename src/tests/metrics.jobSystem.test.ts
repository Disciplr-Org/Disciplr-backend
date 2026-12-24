import { describe, it, expect, jest, beforeAll, beforeEach } from '@jest/globals'
import request from 'supertest'
import type { BackgroundJobSystem } from '../jobs/system.js'

const TEST_METRICS_TOKEN = 'test-metrics-scrape-token'

process.env.METRICS_TOKEN = TEST_METRICS_TOKEN

const createQueryBuilder = () => {
  const builder: Record<string, any> = {
    where: jest.fn(() => builder),
    orderBy: jest.fn(() => builder),
    select: jest.fn(() => builder),
    groupBy: jest.fn(() => builder),
    count: jest.fn(() => builder),
    first: jest.fn<any>().mockResolvedValue(undefined),
    then: (resolve: (value: unknown) => unknown) => Promise.resolve([]).then(resolve),
  }
  return builder
}

const mockDb = Object.assign(
  jest.fn(() => createQueryBuilder()),
  { raw: jest.fn<any>().mockResolvedValue({ rows: [] }) },
)

jest.unstable_mockModule('../db/index.js', () => ({
  db: mockDb,
  default: mockDb,
  pool: { totalCount: 4, idleCount: 4, waitingCount: 0, options: { min: 2, max: 10 } },
}))

let bootstrapApp: typeof import('../app-bootstrap.js').bootstrapApp
let metricsRegistry: typeof import('../routes/metrics.js').metricsRegistry

beforeAll(async () => {
  const { initEnv, _resetEnvForTesting } = await import('../config/env.js')
  _resetEnvForTesting()
  initEnv()

  const bootstrapMod = await import('../app-bootstrap.js')
  const metricsMod = await import('../routes/metrics.js')
  bootstrapApp = bootstrapMod.bootstrapApp
  metricsRegistry = metricsMod.metricsRegistry
})

describe('GET /api/metrics jobSystem integration', () => {
  beforeEach(() => {
    metricsRegistry.resetMetrics()
  })

  it('attaches jobSystem to app.locals and exposes queue depth gauge and failed total counter', async () => {
    let queueDepth = 3
    let failed = 2

    const fakeJobSystem = {
      getMetrics: jest.fn(() => ({
        queueDepth,
        totals: { failed },
      })),
    } as unknown as BackgroundJobSystem

    const { app, jobSystem } = bootstrapApp({ jobSystem: fakeJobSystem })

    expect(jobSystem).toBe(fakeJobSystem)
    expect(app.locals.jobSystem).toBe(fakeJobSystem)

    // First scrape: queueDepth = 3, failed = 2
    const firstRes = await request(app)
      .get('/api/metrics')
      .set('Authorization', `Bearer ${TEST_METRICS_TOKEN}`)

    expect(firstRes.status).toBe(200)
    expect(firstRes.text).toContain('# TYPE disciplr_job_queue_depth gauge')
    expect(firstRes.text).toContain('disciplr_job_queue_depth 3')
    expect(firstRes.text).toContain('# TYPE disciplr_job_failed_total counter')
    expect(firstRes.text).toContain('disciplr_job_failed_total 2')

    // Second scrape with no new failures: counter must not double-count
    const secondRes = await request(app)
      .get('/api/metrics')
      .set('Authorization', `Bearer ${TEST_METRICS_TOKEN}`)

    expect(secondRes.status).toBe(200)
    expect(secondRes.text).toContain('disciplr_job_failed_total 2')

    // After more jobs fail, next scrape increments the counter by the delta
    queueDepth = 1
    failed = 5

    const thirdRes = await request(app)
      .get('/api/metrics')
      .set('Authorization', `Bearer ${TEST_METRICS_TOKEN}`)

    expect(thirdRes.status).toBe(200)
    expect(thirdRes.text).toContain('disciplr_job_queue_depth 1')
    expect(thirdRes.text).toContain('disciplr_job_failed_total 5')
  })
})
