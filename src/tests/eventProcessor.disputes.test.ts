// Must run before any module that reads DATABASE_URL at load time.
import './helpers/useTestDatabaseUrl.js'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals'
import { randomUUID } from 'node:crypto'
import type { Knex } from 'knex'
import { setupTestDatabase, teardownTestDatabase } from './helpers/testDatabase.js'
import { EventProcessor } from '../services/eventProcessor.js'
import { parseHorizonEvent } from '../services/eventParser.js'
import {
  createRawHorizonEvent,
  createRawMilestoneDisputedEvent,
  createRawVaultDisputedEvent,
  createRawVaultDisputeResolvedEvent,
  createRawVerifiedReleasedEvent,
} from './fixtures/horizonEvents.js'
import type { HorizonEvent } from '../services/eventParser.js'
import type { ParsedEvent } from '../types/horizonSync.js'

// Needs a real Postgres (CI provides TEST_DATABASE_URL); skip otherwise.
const hasTestDatabase = Boolean(process.env.TEST_DATABASE_URL)
const describeDb = hasTestDatabase ? describe : describe.skip

let db: Knex
let processor: EventProcessor

const insertVault = async (id: string, status = 'active'): Promise<void> => {
  await db('vaults').insert({
    id,
    creator: 'GXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
    amount: '1000.0000000',
    start_date: new Date('2020-01-01T00:00:00Z'),
    end_date: new Date('2030-01-01T00:00:00Z'),
    verifier: 'GXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
    success_destination: 'GSUCCESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
    failure_destination: 'GFAILUREXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
    status,
  })
}

const insertMilestone = async (
  id: string,
  vaultId: string,
  sortOrder: number,
  overrides: Record<string, unknown> = {},
): Promise<void> => {
  await db('milestones').insert({
    id,
    vault_id: vaultId,
    title: `Milestone ${sortOrder}`,
    description: 'Test milestone',
    target_amount: '500.0000000',
    current_amount: '0',
    amount: '500.0000000',
    sort_order: sortOrder,
    deadline: new Date('2025-06-01T00:00:00Z'),
    status: 'pending',
    ...overrides,
  })
}

const parse = (raw: HorizonEvent): ParsedEvent => {
  const result = parseHorizonEvent(raw)
  if (!result.success) {
    throw new Error(`fixture failed to parse: ${result.error}`)
  }
  return result.event
}

beforeAll(async () => {
  if (!hasTestDatabase) return
  db = await setupTestDatabase()
  processor = new EventProcessor(db, { maxRetries: 1, retryBackoffMs: 1 })
})

beforeEach(async () => {
  if (!hasTestDatabase) return
  await db('milestone_approvals').delete()
  await db('milestones').delete()
  await db('vault_outbox').delete()
  await db('vaults').delete()
  await db('processed_events').delete()
  await db('failed_events').delete()
  await db('verifiers').delete()
})

afterAll(async () => {
  if (db) await teardownTestDatabase(db)
})

describeDb('eventProcessor dispute and release events', () => {
  it('dispute then resolve(active) ends active', async () => {
    const vaultId = randomUUID()
    await insertVault(vaultId, 'active')

    const disputed = parse(createRawVaultDisputedEvent(vaultId))
    const first = await processor.processEvent(disputed)
    expect(first.success).toBe(true)
    expect((await db('vaults').where({ id: vaultId }).first()).status).toBe('disputed')

    const resolved = parse(createRawVaultDisputeResolvedEvent(vaultId, 'active'))
    const second = await processor.processEvent(resolved)
    expect(second.success).toBe(true)
    expect((await db('vaults').where({ id: vaultId }).first()).status).toBe('active')
  })

  it('milestone_disputed unverifies one milestone and supersedes its approvals', async () => {
    const vaultId = randomUUID()
    const milestoneZero = randomUUID()
    const milestoneOne = randomUUID()
    await insertVault(vaultId, 'active')
    await insertMilestone(milestoneZero, vaultId, 0, {
      verified: true,
      verified_at: new Date('2026-01-01T00:00:00Z'),
    })
    await insertMilestone(milestoneOne, vaultId, 1, {
      verified: true,
      verified_at: new Date('2026-01-02T00:00:00Z'),
    })

    await db('verifiers')
      .insert({ user_id: 'verifier-1', status: 'approved' })
      .onConflict('user_id')
      .ignore()
    await db('milestone_approvals').insert({
      milestone_id: milestoneZero,
      verifier_user_id: 'verifier-1',
      approval_status: 'approved',
    })

    const event = parse(createRawMilestoneDisputedEvent(vaultId, 0, 1))
    const result = await processor.processEvent(event)
    expect(result.success).toBe(true)

    const zero = await db('milestones').where({ id: milestoneZero }).first()
    expect(zero.verified).toBe(false)
    expect(zero.verified_at).toBeNull()

    const one = await db('milestones').where({ id: milestoneOne }).first()
    expect(one.verified).toBe(true)
    expect(one.verified_at).not.toBeNull()

    const approval = await db('milestone_approvals')
      .where({ milestone_id: milestoneZero })
      .first()
    expect(approval.superseded).toBe(true)
    expect(approval.superseded_at).not.toBeNull()
  })

  it('processing the same event twice changes nothing the second time', async () => {
    const vaultId = randomUUID()
    await insertVault(vaultId, 'active')
    const event = parse(createRawVaultDisputedEvent(vaultId))

    const first = await processor.processEvent(event)
    const second = await processor.processEvent(event)

    expect(first.success).toBe(true)
    expect(second.success).toBe(true)
    expect(await db('processed_events').where({ event_id: event.eventId })).toHaveLength(1)
    expect((await db('vaults').where({ id: vaultId }).first()).status).toBe('disputed')
  })

  it('vault_dispute_resolved for a vault that is not disputed writes a failed_events row', async () => {
    const vaultId = randomUUID()
    await insertVault(vaultId, 'active')
    const event = parse(createRawVaultDisputeResolvedEvent(vaultId, 'completed'))

    const result = await processor.processEvent(event)
    expect(result.success).toBe(true)
    expect((await db('vaults').where({ id: vaultId }).first()).status).toBe('active')

    const failed = await db('failed_events').where({ event_id: event.eventId }).first()
    expect(failed).toBeDefined()
    expect(failed.error_message).toContain("Invalid vault status transition: 'active' -> 'completed'")
  })

  it('verified_released records the released amount on each verified milestone', async () => {
    const vaultId = randomUUID()
    const released = randomUUID()
    const unverified = randomUUID()
    await insertVault(vaultId, 'active')
    await insertMilestone(released, vaultId, 0, {
      verified: true,
      amount: '400.0000000',
      target_amount: '400.0000000',
    })
    await insertMilestone(unverified, vaultId, 1, {
      verified: false,
      amount: '600.0000000',
      target_amount: '600.0000000',
    })

    const event = parse(createRawVerifiedReleasedEvent(vaultId, 400_000_000n))
    const result = await processor.processEvent(event)
    expect(result.success).toBe(true)

    const releasedRow = await db('milestones').where({ id: released }).first()
    expect(releasedRow.released).toBe(true)
    expect(Number(releasedRow.released_amount)).toBe(400)

    const unverifiedRow = await db('milestones').where({ id: unverified }).first()
    expect(unverifiedRow.released).toBe(false)
    expect(Number(unverifiedRow.released_amount)).toBe(0)
  })

  it('does not apply a vault_disputed event to a terminal vault', async () => {
    const vaultId = randomUUID()
    await insertVault(vaultId, 'completed')
    const event = parse(createRawVaultDisputedEvent(vaultId))

    const result = await processor.processEvent(event)
    expect(result.success).toBe(true)
    expect((await db('vaults').where({ id: vaultId }).first()).status).toBe('completed')
    expect(await db('failed_events').where({ event_id: event.eventId })).toHaveLength(1)
  })

  // Keep the raw event helper referenced so type-only imports are exercised.
  it('parse helper keeps deterministic ids for raw events', () => {
    const raw = createRawHorizonEvent('vault_disputed', {}, { txHash: 'tx-raw', id: 'tx-raw-3' })
    expect(raw.txHash).toBe('tx-raw')
  })
})
