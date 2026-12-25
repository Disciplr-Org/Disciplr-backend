/**
 * Shared in-memory knex mock for milestone_approvals tests.
 *
 * Used by both tests/multiVerifier.test.ts and tests/multiVerifier.veto.test.ts
 * so the mock logic is defined once and kept consistent.
 *
 * Usage (in each test file, before any import of src modules):
 *
 *   import { buildKnexMock } from '../src/tests/helpers/knexMilestoneApprovalsMock.js'
 *
 *   const knexMock = buildKnexMock()
 *
 *   jest.unstable_mockModule('../src/db/knex.js', () => ({
 *     db: knexMock.db,
 *     closeDatabase: knexMock.closeDatabase,
 *   }))
 */

export type MilestoneApprovalRow = {
  id: string
  milestone_id: string
  verifier_user_id: string
  approval_status: string
  created_at: Date
  updated_at: Date
}

let store: MilestoneApprovalRow[] = []
let idSeq = 0

function makeRow(
  milestoneId: string,
  verifierUserId: string,
  approvalStatus: string,
): MilestoneApprovalRow {
  return {
    id: String(++idSeq),
    milestone_id: milestoneId,
    verifier_user_id: verifierUserId,
    approval_status: approvalStatus,
    created_at: new Date(),
    updated_at: new Date(),
  }
}

function buildQuery(table: string) {
  const q: any = {
    _table: table,
    _wheres: {} as Record<string, unknown>,
    _inserted: undefined as MilestoneApprovalRow[] | undefined,
  }

  q.where = (conds: Record<string, unknown>) => {
    Object.assign(q._wheres, conds)
    return q
  }

  q.first = async () => {
    if (q._table === 'milestone_approvals') {
      return (
        store.find((r) =>
          Object.entries(q._wheres).every(([k, v]) => (r as any)[k] === v),
        ) ?? null
      )
    }
    return null
  }

  q.insert = (data: any) => {
    const dup = store.find(
      (r) =>
        r.milestone_id === data.milestone_id &&
        r.verifier_user_id === data.verifier_user_id,
    )
    if (dup) {
      const err: any = new Error(
        'duplicate key value violates unique constraint "idx_milestone_approvals_unique"',
      )
      err.code = '23505'
      throw err
    }
    const row = {
      ...makeRow(data.milestone_id, data.verifier_user_id, data.approval_status),
      ...data,
    }
    store.push(row)
    q._inserted = [row]
    return q
  }

  q.returning = (_fields: string) => q._inserted ?? []
  q.orderBy = () => q
  q.select = () => q

  q.count = (_expr: string) => {
    const countQ: any = {
      _wheres: { ...q._wheres },
      _table: q._table,
    }
    countQ.where = (conds: Record<string, unknown>) => {
      Object.assign(countQ._wheres, conds)
      return countQ
    }
    countQ.first = async () => {
      const count = store.filter((r) =>
        Object.entries(countQ._wheres).every(([k, v]) => (r as any)[k] === v),
      ).length
      return { count: String(count) }
    }
    countQ.then = (resolve: any, reject: any) => {
      try {
        const count = store.filter((r) =>
          Object.entries(countQ._wheres).every(([k, v]) => (r as any)[k] === v),
        ).length
        resolve([{ count: String(count) }])
      } catch (e) {
        reject(e)
      }
      return Promise.resolve()
    }
    return countQ
  }

  // Make the query itself awaitable — resolves to matching rows.
  q.then = (resolve: any, reject: any) => {
    try {
      const rows = store.filter((r) =>
        Object.entries(q._wheres).every(([k, v]) => (r as any)[k] === v),
      )
      resolve(rows)
    } catch (e) {
      reject(e)
    }
    return Promise.resolve()
  }

  q.del = async () => {
    store = store.filter(
      (r) =>
        !Object.entries(q._wheres).every(([k, v]) => (r as any)[k] === v),
    )
  }

  return q
}

/**
 * Returns the knex mock factory function and store management utilities.
 * Call this once per test file at module level to share state across tests.
 */
export function buildKnexMock() {
  function db(table: string) {
    return buildQuery(table)
  }
  db.fn = { now: () => new Date() }
  db.transaction = async (cb: any) => cb(db)

  return {
    db,
    closeDatabase: () => {},
    /** Reset the in-memory store and ID sequence (call in beforeEach). */
    resetStore() {
      store = []
      idSeq = 0
    },
  }
}
