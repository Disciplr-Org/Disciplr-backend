/**
 * EventProcessor coverage for on-chain `deadline_extended` events (issue #2031).
 *
 * The processor must move `vaults.end_date` forward idempotently, refuse to
 * touch a vault that is no longer active (recording it in `failed_events`), and
 * keep a retryable dependency failure for a vault that has not been synced yet.
 *
 * A minimal in-memory knex stand-in is used so the real transaction routing and
 * idempotency code paths run without a database.
 */
import { describe, expect, it } from '@jest/globals'
import { EventProcessor } from '../services/eventProcessor.js'
import { createMockDeadlineExtendedEvent } from './fixtures/horizonEvents.js'
import type { ParsedEvent } from '../types/horizonSync.js'
import type { DeadlineExtendedEventPayload } from '../types/horizonSync.js'

type Row = Record<string, any>

const VAULT_ID = '550e8400-e29b-41d4-a716-446655440300'
const OLD_END = new Date('2026-02-01T00:00:00.000Z')
const NEW_END = new Date('2026-03-01T00:00:00.000Z')

function makeFakeDb(seed: { vaults?: Row[] } = {}) {
  const tables: Record<string, Row[]> = {
    vaults: seed.vaults ?? [],
    processed_events: [],
    failed_events: [],
    vault_outbox: [],
  }

  const valueMatches = (left: unknown, right: unknown): boolean => {
    if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime()
    return left === right
  }

  const compare = (left: any, operator: string, right: any): boolean => {
    if (operator === '<') {
      const a = left instanceof Date ? left.getTime() : left
      const b = right instanceof Date ? right.getTime() : right
      return a < b
    }
    if (operator === '>') {
      const a = left instanceof Date ? left.getTime() : left
      const b = right instanceof Date ? right.getTime() : right
      return a > b
    }
    return valueMatches(left, right)
  }

  const makeBuilder = (table: string) => {
    const filters: Array<(row: Row) => boolean> = []

    const selected = () => (tables[table] ?? []).filter(row => filters.every(fn => fn(row)))
    const clone = (row: Row): Row => ({ ...row })

    const builder: any = {
      where(...args: any[]) {
        if (typeof args[0] === 'object' && args[0] !== null) {
          filters.push(row => Object.entries(args[0]).every(([key, value]) => valueMatches(row[key], value)))
        } else if (args.length >= 2) {
          const [column, operator, value] = args.length === 3 ? args : [args[0], '=', args[1]]
          filters.push(row => compare(row[column], operator, value))
        }
        return builder
      },
      whereIn(column: string, values: unknown[]) {
        filters.push(row => values.some(value => valueMatches(row[column], value)))
        return builder
      },
      select() {
        return builder
      },
      orderBy() {
        return builder
      },
      first() {
        const row = selected()[0]
        return Promise.resolve(row ? clone(row) : undefined)
      },
      update(patch: Row) {
        const rows = selected()
        for (const row of rows) Object.assign(row, patch)
        return Promise.resolve(rows.length)
      },
      insert(input: Row | Row[]) {
        const rows = (Array.isArray(input) ? input : [input]).map(row => ({ ...row }))
        tables[table].push(...rows)
        return {
          onConflict: () => ({ ignore: () => Promise.resolve() }),
          then: (resolve: (value: unknown) => unknown) => Promise.resolve(rows.length).then(resolve),
        }
      },
    }

    return builder
  }

  const db: any = (table: string) => makeBuilder(table)
  db.transaction = async () => {
    const trx: any = (table: string) => makeBuilder(table)
    trx.commit = async () => undefined
    trx.rollback = async () => undefined
    return trx
  }
  db.tables = tables

  return db
}

function makeProcessor(db: any) {
  return new EventProcessor(db, { maxRetries: 1, retryBackoffMs: 1, batchSize: 10 })
}

function makeEvent(overrides: Partial<DeadlineExtendedEventPayload> = {}, eventId = 'tx-deadline:0'): ParsedEvent {
  const base = createMockDeadlineExtendedEvent()
  return {
    ...base,
    eventId,
    transactionHash: eventId.split(':')[0],
    payload: {
      vaultId: VAULT_ID,
      oldEndTimestamp: OLD_END,
      newEndTimestamp: NEW_END,
      ...overrides,
    },
  }
}

function activeVault(overrides: Row = {}): Row {
  return { id: VAULT_ID, status: 'active', end_date: OLD_END, ...overrides }
}

describe('EventProcessor deadline_extended', () => {
  it('moves vaults.end_date to the new on-chain deadline', async () => {
    const db = makeFakeDb({ vaults: [activeVault()] })
    const processor = makeProcessor(db)

    const result = await processor.processEvent(makeEvent())

    expect(result.success).toBe(true)
    expect(db.tables.vaults[0].end_date).toEqual(NEW_END)
    expect(db.tables.processed_events).toHaveLength(1)
    expect(db.tables.failed_events).toHaveLength(0)
  })

  it('applies a replayed extension only once', async () => {
    const db = makeFakeDb({ vaults: [activeVault()] })
    const processor = makeProcessor(db)
    const event = makeEvent()

    const first = await processor.processEvent(event)
    const second = await processor.processEvent(event)

    expect(first.success).toBe(true)
    expect(second.success).toBe(true)
    expect(db.tables.vaults[0].end_date).toEqual(NEW_END)
    // The second delivery is skipped, so the event is recorded once.
    expect(db.tables.processed_events).toHaveLength(1)
  })

  it('ignores an out-of-order event that would move the deadline backwards', async () => {
    const db = makeFakeDb({ vaults: [activeVault({ end_date: new Date('2026-04-01T00:00:00.000Z') })] })
    const processor = makeProcessor(db)

    const result = await processor.processEvent(makeEvent())

    expect(result.success).toBe(true)
    expect(db.tables.vaults[0].end_date).toEqual(new Date('2026-04-01T00:00:00.000Z'))
  })

  it('records a failed_event when the vault is not active', async () => {
    const db = makeFakeDb({ vaults: [activeVault({ status: 'completed' })] })
    const processor = makeProcessor(db)

    const result = await processor.processEvent(makeEvent())

    expect(result.success).toBe(true)
    expect(db.tables.vaults[0].end_date).toEqual(OLD_END)
    expect(db.tables.failed_events).toHaveLength(1)
    expect(db.tables.failed_events[0].event_id).toBe('tx-deadline:0')
    expect(db.tables.failed_events[0].error_message).toContain('not active')
    expect(db.tables.failed_events[0].error_message).toContain('completed')
    // The event is still recorded so a re-delivery does not repeat the work.
    expect(db.tables.processed_events).toHaveLength(1)
  })

  it('reports a retryable failure when the vault has not been synced yet', async () => {
    const db = makeFakeDb()
    const processor = makeProcessor(db)

    const result = await processor.processEvent(makeEvent())

    expect(result.success).toBe(false)
    expect(result.error).toContain('Vault not found')
    // Nothing was applied to a nonexistent vault.
    expect(db.tables.vaults).toHaveLength(0)
  })
})
