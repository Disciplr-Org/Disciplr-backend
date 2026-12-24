import './helpers/useTestDatabaseUrl.js'
import { jest, describe, expect, it, afterAll } from '@jest/globals'
import crypto from 'crypto'
import knex, { type Knex } from 'knex'

function makeVector(seed: number, dims = 768): number[] {
  const v: number[] = []
  let s = seed
  for (let i = 0; i < dims; i++) {
    s = (s * 1664525 + 1013904223) & 0xffffffff
    v.push((s & 0xffff) / 0xffff - 0.5)
  }
  const norm = Math.sqrt(v.reduce((acc, x) => acc + x * x, 0))
  return v.map((x) => x / norm)
}

function buildSql(strings: TemplateStringsArray, values: unknown[]): string {
  let sql = ''
  for (let i = 0; i < strings.length; i++) {
    sql += strings[i]
    if (i < values.length) sql += '?'
  }
  return sql
}

const hasTestDatabase = Boolean(process.env.TEST_DATABASE_URL)
let testDb: Knex | undefined
let pgvectorAvailable = false
let vaultId = ''
const milestoneIds: string[] = []
const verifierId = 'test-verifier-user'

if (hasTestDatabase && process.env.DATABASE_URL) {
  const candidate = knex({
    client: 'pg',
    connection: process.env.DATABASE_URL,
    migrations: {
      directory: './db/migrations',
      extension: 'cjs',
      tableName: 'knex_migrations',
    },
    acquireConnectionTimeout: 5000,
  })

  if (
    !(await candidate.schema.hasTable('milestone_embeddings')) ||
    !(await candidate.schema.hasTable('evidence_references'))
  ) {
    await candidate.migrate.latest()
  }

  const result = await candidate.raw(
    `SELECT 1 FROM pg_extension WHERE extname = 'vector'`,
  )
  pgvectorAvailable = result.rows.length > 0

  if (pgvectorAvailable) {
    try {
      await candidate.raw('CREATE EXTENSION IF NOT EXISTS vector')
      await candidate.raw('CREATE EXTENSION IF NOT EXISTS pg_trgm')

      // Setup user and vault
      await candidate.raw(
        `INSERT INTO verifiers (user_id, status, display_name)
         VALUES (?, 'approved', 'Test Verifier')
         ON CONFLICT (user_id) DO NOTHING`,
        [verifierId],
      )

      vaultId = crypto.randomUUID()
      await candidate.raw(
        `INSERT INTO vaults (
           id, name, creator, amount, start_date, end_date, verifier,
           success_destination, failure_destination, status, created_at, updated_at
         ) VALUES (
           ?, 'Test Vault',
           'GXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
           '1000.0000000', NOW(), NOW() + INTERVAL '1 day',
           'GXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
           'GSUCCESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
           'GFAILUREXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
           'active', NOW(), NOW()
         )`,
        [vaultId],
      )

      // Setup dummy evidence (query + 4 targets)
      const datasets = [
        { seed: 1, hash: 'hash-abc', url: 'https://example.com/doc1' }, // Query milestone
        { seed: 1, hash: 'hash-xyz', url: 'https://example.com/doc2' }, // Very similar vector, different text
        { seed: 9, hash: 'hash-abc', url: 'https://example.com/doc1' }, // Different vector, exact same text
        { seed: 8, hash: 'hash-123', url: 'https://example.com/other' }, // completely different
        { seed: 2, hash: 'hash-abd', url: 'https://example.com/doc1-edit' }, // Similar vector, similar text
      ]

      for (const data of datasets) {
        const mId = crypto.randomUUID()
        milestoneIds.push(mId)

        await candidate.raw(
          `INSERT INTO milestones (
             id, vault_id, title, description, amount, target_amount,
             current_amount, deadline, status, created_at, updated_at
           ) VALUES (
             ?, ?, 'Test Milestone', 'Test milestone description',
             '1000.0000000', '1000.0000000', '0', NOW() + INTERVAL '1 day',
             'pending', NOW(), NOW()
           )`,
          [mId, vaultId],
        )

        const vec = `[${makeVector(data.seed).join(',')}]`
        await candidate.raw(
          `INSERT INTO milestone_embeddings (milestone_id, embedding, created_at, updated_at)
           VALUES (?, CAST(? AS vector), NOW(), NOW())`,
          [mId, vec],
        )

        const vId = crypto.randomUUID()
        await candidate.raw(
          `INSERT INTO verifications (id, verifier_user_id, target_id, result)
           VALUES (?, ?, ?, 'approved')`,
          [vId, verifierId, mId],
        )

        await candidate.raw(
          `INSERT INTO evidence_references (verification_id, evidence_hash, reference_url, expires_at, created_at)
           VALUES (?, ?, ?, NOW() + INTERVAL '1 day', NOW())`,
          [vId, data.hash, data.url],
        )
      }

      testDb = candidate
    } catch (error) {
      await candidate.destroy()
      throw error
    }
  } else {
    await candidate.destroy()
  }
}

const prismaAdapter = {
  async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
    if (!testDb) return []
    const result = await testDb.raw(buildSql(strings, values), values)
    return result.rows
  },
  async $executeRaw(strings: TemplateStringsArray, ...values: unknown[]) {
    if (!testDb) return 0
    const result = await testDb.raw(buildSql(strings, values), values)
    return result.rowCount ?? 0
  },
  async $disconnect() {
    return undefined
  },
}

jest.unstable_mockModule('../lib/prisma.js', () => ({ prisma: prismaAdapter }))
const { findSimilar } = await import('../services/evidence.js')

afterAll(async () => {
  const db = testDb
  if (!db) return
  try {
    if (pgvectorAvailable && milestoneIds.length > 0) {
      for (const mId of milestoneIds) {
        await db.raw(
          `DELETE FROM evidence_references WHERE verification_id IN (SELECT id FROM verifications WHERE target_id = ?)`,
          [mId],
        )
        await db.raw(`DELETE FROM verifications WHERE target_id = ?`, [mId])
        await db.raw(`DELETE FROM milestone_embeddings WHERE milestone_id = ?`, [mId])
        await db.raw(`DELETE FROM milestones WHERE id = ?`, [mId])
      }
      if (vaultId) {
        await db.raw(`DELETE FROM vaults WHERE id = ?`, [vaultId])
      }
      await db.raw(`DELETE FROM verifiers WHERE user_id = ?`, [verifierId])
    }
  } finally {
    await db.destroy()
  }
})

const describeIfPgvector = pgvectorAvailable ? describe : describe.skip

describeIfPgvector('Evidence Similarity Search', () => {
  it('returns near-duplicate evidence (keyword + vector matching)', async () => {
    const queryMilestoneId = milestoneIds[0]
    const results = await findSimilar(queryMilestoneId)

    expect(results.length).toBeGreaterThan(0)

    // Exact text match (datasets[2]) should rank highly because keywordDistance = 0
    const exactTextMatch = results.find((r) => r.milestoneId === milestoneIds[2])
    expect(exactTextMatch).toBeDefined()
    expect(exactTextMatch!.keywordDistance).toBeCloseTo(0)

    // Exact vector match (datasets[1]) should rank highly because vectorDistance = 0
    const exactVectorMatch = results.find((r) => r.milestoneId === milestoneIds[1])
    expect(exactVectorMatch).toBeDefined()
    expect(exactVectorMatch!.vectorDistance).toBeCloseTo(0)

    // Check that fused score orders correctly
    for (let i = 1; i < results.length; i++) {
      expect(results[i].fusedScore).toBeGreaterThanOrEqual(results[i - 1].fusedScore)
    }
  })

  it('can weight vector similarity over keyword similarity', async () => {
    const queryMilestoneId = milestoneIds[0]
    const results = await findSimilar(queryMilestoneId, { vectorWeight: 1.0, keywordWeight: 0.0 })

    // If only vector is weighted, the exact vector match (index 1) should be #1
    expect(results[0].milestoneId).toBe(milestoneIds[1])
  })

  it('can weight keyword similarity over vector similarity', async () => {
    const queryMilestoneId = milestoneIds[0]
    const results = await findSimilar(queryMilestoneId, { vectorWeight: 0.0, keywordWeight: 1.0 })

    // If only keyword is weighted, the exact keyword match (index 2) should be #1
    expect(results[0].milestoneId).toBe(milestoneIds[2])
  })

  it('stays under a latency budget of 50ms', async () => {
    const queryMilestoneId = milestoneIds[0]

    const start = performance.now()
    await findSimilar(queryMilestoneId)
    const end = performance.now()

    // Latency
    expect(end - start).toBeLessThan(50) // 50ms budget
  })
})
