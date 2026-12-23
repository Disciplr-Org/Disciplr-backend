import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'

// ─── Mocks ────────────────────────────────────────────────────────────────────

const mockKnexIndexChain: any = {
  where: jest.fn().mockReturnThis(),
  limit: jest.fn().mockReturnThis(),
  insert: jest.fn().mockReturnThis(),
  onConflict: jest.fn().mockReturnThis(),
  merge: jest.fn().mockResolvedValue(true),
  select: jest.fn().mockReturnThis(),
  first: jest.fn(),
  then: jest.fn((resolve: any) => resolve([])),
  // Used by runExpirationCheck's heartbeat lock + expired-vault batch query
  ignore: jest.fn().mockResolvedValue(true),
  forUpdate: jest.fn().mockReturnThis(),
  noWait: jest.fn().mockReturnThis(),
  update: jest.fn().mockResolvedValue(1),
  whereRaw: jest.fn().mockReturnThis(),
  whereExists: jest.fn().mockReturnThis(),
  whereNotExists: jest.fn().mockReturnThis(),
  orderBy: jest.fn().mockReturnThis(),
  skipLocked: jest.fn().mockReturnThis(),
}
const mockKnexIndex = jest.fn(() => mockKnexIndexChain) as any

// runExpirationCheck now does all of its work inside db.transaction().
const mockTrx = jest.fn(() => mockKnexIndexChain) as any
mockTrx.commit = jest.fn<any>().mockResolvedValue(undefined)
mockTrx.rollback = jest.fn<any>().mockResolvedValue(undefined)
mockTrx.raw = jest.fn()
mockKnexIndex.transaction = jest.fn(async () => mockTrx)

const mockKnexKnexChain: any = {
  where: jest.fn().mockReturnThis(),
  limit: jest.fn().mockReturnThis(),
  insert: jest.fn().mockReturnThis(),
  onConflict: jest.fn().mockReturnThis(),
  merge: jest.fn().mockResolvedValue(true),
  select: jest.fn().mockReturnThis(),
  first: jest.fn(),
  then: jest.fn((resolve: any) => resolve([])),
}
const mockKnexKnex = jest.fn(() => mockKnexKnexChain) as any
mockKnexKnex.migrate = { list: jest.fn<any>().mockResolvedValue([[], []]) }

jest.unstable_mockModule('../db/index.js', () => ({
  default: mockKnexIndex,
  db: mockKnexIndex,
}))

jest.unstable_mockModule('../db/knex.js', () => ({
  db: mockKnexKnex,
}))

jest.unstable_mockModule('../services/deferredReminders.service.js', () => ({
  getPendingCount: jest.fn<any>().mockResolvedValue(0),
  getDueCount: jest.fn<any>().mockResolvedValue(0),
}))

jest.unstable_mockModule('../lib/prisma.js', () => ({
  prisma: { $queryRaw: jest.fn<any>().mockResolvedValue([{ '?column?': 1 }]) },
}))

// Mock jobs system
const mockJobSystem = {
  getMetrics: jest.fn().mockReturnValue({
    running: true,
    queueDepth: 0,
    activeJobs: 0,
    totals: { enqueued: 0, completed: 0, failed: 0 },
  }),
}

// ─── Import subject ──────────────────────────────────────────────────────────

const {
  startExpirationChecker,
  stopExpirationChecker,
  startCohortRefreshScheduler,
  stopCohortRefreshScheduler,
  checkCohortRefreshJob,
} = await import('./../services/expirationScheduler.js')
const { healthService } = await import('./../services/healthService.js')
const { setPgPoolForTest } = await import('./../db/pool.js')
const { jobNameToAdvisoryLockKey } = await import('./../db/advisoryLock.js')

// Helper to flush promises
// setImmediate is not faked (see useFakeTimers below), so this drains the
// async chain in runExpirationCheck without relying on the faked setTimeout.
const flushPromises = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

describe('expirationScheduler and healthService heartbeat integration', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    delete process.env.SCHEDULER_DEGRADED_THRESHOLD_MS
    delete process.env.SCHEDULER_DOWN_THRESHOLD_MS
  })

  afterEach(() => {
    stopExpirationChecker()
    jest.useRealTimers()
  })

  it('writes a heartbeat on startup/run', async () => {
    mockKnexIndexChain.then.mockImplementation((resolve: any) => resolve([]))
    startExpirationChecker(60000, mockJobSystem as any)
    
    // Allow runCheck to run through its async chain
    jest.advanceTimersByTime(1)
    await flushPromises()

    expect(mockKnexIndex.transaction).toHaveBeenCalled()
    expect(mockTrx).toHaveBeenCalledWith('scheduler_heartbeats')
    expect(mockKnexIndexChain.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'expiration_scheduler',
        last_run_at: expect.any(Date),
      })
    )
  })

  it('checkExpirationScheduler returns down when no heartbeat is present', async () => {
    mockKnexKnexChain.first.mockResolvedValue(undefined)
    const result = await healthService.checkExpirationScheduler()
    expect(result.status).toBe('down')
    expect(result.error).toMatch(/No heartbeat recorded/i)
  })

  it('checkExpirationScheduler returns up when heartbeat is fresh', async () => {
    mockKnexKnexChain.first.mockResolvedValue({
      last_run_at: new Date(),
    })
    const result = await healthService.checkExpirationScheduler()
    expect(result.status).toBe('up')
    expect(result.timeSinceLastRunMs).toBeLessThan(1000)
  })

  it('checkExpirationScheduler returns stale when heartbeat is stale but not down', async () => {
    // 4 minutes ago is between 3 mins degraded and 10 mins down
    mockKnexKnexChain.first.mockResolvedValue({
      last_run_at: new Date(Date.now() - 4 * 60 * 1000),
    })
    const result = await healthService.checkExpirationScheduler()
    expect(result.status).toBe('stale')
    expect(result.error).toMatch(/Heartbeat is stale/i)
  })

  it('checkExpirationScheduler returns down when heartbeat is extremely stale', async () => {
    // 11 minutes ago is > 10 mins down threshold
    mockKnexKnexChain.first.mockResolvedValue({
      last_run_at: new Date(Date.now() - 11 * 60 * 1000),
    })
    const result = await healthService.checkExpirationScheduler()
    expect(result.status).toBe('down')
    expect(result.error).toMatch(/Scheduler appears to be down/i)
  })

  it('buildDeepHealthStatus includes expirationScheduler status', async () => {
    mockKnexKnexChain.first.mockResolvedValue({
      last_run_at: new Date(),
    })
    const result = await healthService.buildDeepHealthStatus(mockJobSystem as any)
    expect(result.status).toBe('ok')
    expect(result.details.expirationScheduler).toBeDefined()
    expect(result.details.expirationScheduler.status).toBe('up')
  })
})

describe('startCohortRefreshScheduler advisory lock', () => {
  const expectedLockKeys = jobNameToAdvisoryLockKey('vault_cohort_refresh_job')

  beforeEach(() => {
    jest.clearAllMocks()
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
  })

  afterEach(() => {
    stopCohortRefreshScheduler()
    setPgPoolForTest(null)
    jest.useRealTimers()
  })

  it('acquires lock, runs REFRESH CONCURRENTLY, writes heartbeat, and unlocks on the same client', async () => {
    const query = jest.fn<any>(async (sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) {
        return { rows: [{ acquired: true }] }
      }
      return { rows: [] }
    })
    const release = jest.fn()
    const mockPool = {
      connect: jest.fn<any>().mockResolvedValue({ query, release }),
    }
    setPgPoolForTest(mockPool as any)

    startCohortRefreshScheduler(3_600_000)
    await flushPromises()

    expect(mockPool.connect).toHaveBeenCalledTimes(1)
    expect(query).toHaveBeenNthCalledWith(
      1,
      'SELECT pg_try_advisory_lock($1, $2) AS acquired',
      expectedLockKeys,
    )
    expect(query).toHaveBeenNthCalledWith(
      2,
      'REFRESH MATERIALIZED VIEW CONCURRENTLY vault_cohort_retention',
    )
    expect(query).toHaveBeenNthCalledWith(
      3,
      'SELECT pg_advisory_unlock($1, $2)',
      expectedLockKeys,
    )
    expect(release).toHaveBeenCalledTimes(1)
    expect(mockKnexIndex).toHaveBeenCalledWith('scheduler_heartbeats')
    expect(mockKnexIndexChain.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'vault_cohort_refresh_job',
        last_run_at: expect.any(Date),
      }),
    )
    expect(checkCohortRefreshJob()).toEqual({ healthy: true, error: null })
  })

  it('skips refresh without touching health or heartbeats when lock is not acquired', async () => {
    const debugSpy = jest.spyOn(console, 'debug').mockImplementation(() => {})
    const query = jest.fn<any>(async (sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) {
        return { rows: [{ acquired: false }] }
      }
      return { rows: [] }
    })
    const release = jest.fn()
    const mockPool = {
      connect: jest.fn<any>().mockResolvedValue({ query, release }),
    }
    setPgPoolForTest(mockPool as any)

    startCohortRefreshScheduler(3_600_000)
    await flushPromises()

    expect(mockPool.connect).toHaveBeenCalledTimes(1)
    expect(query).toHaveBeenCalledTimes(1)
    expect(query).toHaveBeenCalledWith(
      'SELECT pg_try_advisory_lock($1, $2) AS acquired',
      expectedLockKeys,
    )
    expect(release).toHaveBeenCalledTimes(1)
    expect(mockKnexIndex).not.toHaveBeenCalledWith('scheduler_heartbeats')
    expect(checkCohortRefreshJob().healthy).toBe(true)
    expect(debugSpy).toHaveBeenCalledTimes(1)
    debugSpy.mockRestore()
  })

  it('still releases the advisory lock when refresh fails', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    const query = jest.fn<any>(async (sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) {
        return { rows: [{ acquired: true }] }
      }
      if (sql.includes('REFRESH MATERIALIZED VIEW')) {
        throw new Error('concurrent refresh failed')
      }
      return { rows: [] }
    })
    const release = jest.fn()
    const mockPool = {
      connect: jest.fn<any>().mockResolvedValue({ query, release }),
    }
    setPgPoolForTest(mockPool as any)

    startCohortRefreshScheduler(3_600_000)
    await flushPromises()

    expect(query).toHaveBeenCalledWith(
      'SELECT pg_advisory_unlock($1, $2)',
      expectedLockKeys,
    )
    expect(release).toHaveBeenCalledTimes(1)
    expect(checkCohortRefreshJob()).toEqual({
      healthy: false,
      error: 'concurrent refresh failed',
    })
    errorSpy.mockRestore()
  })
})
