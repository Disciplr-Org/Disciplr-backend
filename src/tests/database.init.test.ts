import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import type { Pool } from 'pg'

const mockQuery = jest.fn<(sql: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>>()
const mockGetPgPool = jest.fn<() => Pool | null>()

jest.unstable_mockModule('../db/pool.js', () => ({
  getPgPool: mockGetPgPool,
}))

const { initializeDatabase } = await import('../db/database.js')

const flushPromises = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

describe('initializeDatabase', () => {
  let errorSpy: jest.SpiedFunction<typeof console.error>

  beforeEach(() => {
    mockQuery.mockReset()
    mockGetPgPool.mockReset()
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    errorSpy.mockRestore()
  })

  it('probes analytics_vault_summary via to_regclass and never issues CREATE TABLE or DDL', async () => {
    mockGetPgPool.mockReturnValue({ query: mockQuery } as unknown as Pool)
    mockQuery.mockResolvedValue({ rows: [{ table_name: 'analytics_vault_summary' }] })

    initializeDatabase()
    await flushPromises()

    expect(mockQuery).toHaveBeenCalledTimes(1)
    const issuedSql = mockQuery.mock.calls.map(([sql]) => sql)
    expect(issuedSql[0]).toContain("to_regclass('analytics_vault_summary')")
    for (const sql of issuedSql) {
      expect(sql).not.toMatch(/\bCREATE\s+(TABLE|INDEX)\b/i)
    }
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('logs one clear error naming npm run migrate:latest when analytics_vault_summary is missing', async () => {
    mockGetPgPool.mockReturnValue({ query: mockQuery } as unknown as Pool)
    mockQuery.mockResolvedValue({ rows: [{ table_name: null }] })

    initializeDatabase()
    await flushPromises()

    expect(mockQuery).toHaveBeenCalledTimes(1)
    expect(mockQuery.mock.calls[0][0]).not.toMatch(/\bCREATE\s+TABLE\b/i)
    expect(errorSpy).toHaveBeenCalledTimes(1)
    const message = String(errorSpy.mock.calls[0][0])
    expect(message).toContain('analytics_vault_summary')
    expect(message).toContain('npm run migrate:latest')
  })

  it('logs an error when the probe query rejects instead of throwing', async () => {
    mockGetPgPool.mockReturnValue({ query: mockQuery } as unknown as Pool)
    const dbError = new Error('connection refused')
    mockQuery.mockRejectedValue(dbError)

    expect(() => initializeDatabase()).not.toThrow()
    await flushPromises()

    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(errorSpy.mock.calls[0][1]).toBe(dbError)
  })

  it('does not throw synchronously when no PostgreSQL pool is configured', () => {
    mockGetPgPool.mockReturnValue(null)

    expect(() => initializeDatabase()).not.toThrow()
    expect(mockQuery).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(String(errorSpy.mock.calls[0][0])).toContain('npm run migrate:latest')
  })
})
