/**
 * Integration coverage for the transactional vault outbox producer.
 *
 * Set TEST_DATABASE_URL to an isolated PostgreSQL database before running:
 * npm test -- src/tests/outbox.producer.test.ts
 */
import { jest } from '@jest/globals'
import { randomUUID } from 'node:crypto'

const testDatabaseUrl = process.env.TEST_DATABASE_URL
if (testDatabaseUrl) {
  // The application database modules read DATABASE_URL during module init.
  process.env.DATABASE_URL = testDatabaseUrl
}

const mockDispatchWebhookEvent = jest.fn<any>().mockResolvedValue([])
jest.unstable_mockModule('../services/webhooks.js', () => ({
  dispatchWebhookEvent: mockDispatchWebhookEvent,
}))

if (testDatabaseUrl) {
  const [dbModule, poolModule, knexModule, pgModule, vaultStore, outboxRelay, verifiers, vaultTransitions] = await Promise.all([
    import('../db/index.js'),
    import('../db/pool.js'),
    import('../db/knex.js'),
    import('pg'),
    import('../services/vaultStore.js'),
    import('../services/outboxRelay.js'),
    import('../services/verifiers.js'),
    import('../services/vaultTransitions.js'),
  ])

  const { db } = dbModule
  const { setPgPoolForTest } = poolModule
  const pool = new pgModule.Pool({ connectionString: testDatabaseUrl })
  const { createVaultWithMilestones, cancelVaultById } = vaultStore
  const { appendVaultOutboxEvent, relayOutboxBatch, replayForVault } = outboxRelay
  const { recordMilestoneApproval } = verifiers
  const { transitionVaultStatus } = vaultTransitions

  const createOrganization = async (): Promise<string> => {
    const id = randomUUID()
    await db('organizations').insert({
      id,
      name: 'Outbox producer integration test',
      slug: `outbox-test-${id}`,
    })
    return id
  }

  const createVault = async (orgId?: string) => {
    const { vault } = await createVaultWithMilestones({
      amount: '1000',
      startDate: '2030-01-01T00:00:00.000Z',
      endDate: '2030-06-01T00:00:00.000Z',
      verifier: 'GXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
      destinations: {
        success: 'GSUCCESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
        failure: 'GFAILUREXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
      },
      creator: 'GXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX',
      milestones: [
        { title: 'Delivery', dueDate: '2030-05-01T00:00:00.000Z', amount: '1000' },
      ],
      orgId,
    })
    return vault
  }

  describe('vault transactional outbox producers', () => {
    beforeAll(async () => {
      setPgPoolForTest(pool)
      await db.migrate.latest()
    })

    beforeEach(async () => {
      mockDispatchWebhookEvent.mockClear()
      await db('vault_outbox').delete()
    })

    afterAll(async () => {
      await pool.end()
      await knexModule.closeDatabase()
      await db.destroy()
    })

    test('creates and cancels a vault with ordered lifecycle events that relay and replay', async () => {
      const organizationId = await createOrganization()
      const vault = await createVault(organizationId)

      const createdRows = await db('vault_outbox')
        .whereRaw("payload->'data'->>'vaultId' = ?", [vault.id])
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
      expect(createdRows).toHaveLength(1)
      expect(createdRows[0].event_type).toBe('vault.created')
      expect(createdRows[0].payload).toMatchObject({
        eventId: createdRows[0].event_id,
        eventType: 'vault.created',
        organizationId,
        data: { vaultId: vault.id },
      })
      expect(createdRows[0].payload.occurredAt).toBeTruthy()

      const cancelled = await cancelVaultById(vault.id, 'outbox-test-actor')
      expect('error' in cancelled).toBe(false)

      const lifecycleRows = await db('vault_outbox')
        .whereRaw("payload->'data'->>'vaultId' = ?", [vault.id])
        .orderBy('created_at', 'asc')
      expect(lifecycleRows.map((row: { event_type: string }) => row.event_type)).toEqual([
        'vault.created',
        'vault.cancelled',
      ])

      expect(await relayOutboxBatch()).toBe(2)
      expect(mockDispatchWebhookEvent).toHaveBeenCalledTimes(2)
      expect(mockDispatchWebhookEvent.mock.calls.map(([payload]) => payload.eventType)).toEqual([
        'vault.created',
        'vault.cancelled',
      ])
      expect(mockDispatchWebhookEvent.mock.calls.every(([payload]) => payload.data.vaultId === vault.id)).toBe(true)

      mockDispatchWebhookEvent.mockClear()
      const replay = await replayForVault(vault.id)
      expect(replay).toEqual({ count: 2, hasMore: false })
      expect(mockDispatchWebhookEvent).toHaveBeenCalledTimes(2)
      expect(mockDispatchWebhookEvent.mock.calls.every(([payload]) => payload.data.vaultId === vault.id)).toBe(true)
    })

    test('emits milestone approval and vault completion events in their state transactions', async () => {
      const organizationId = await createOrganization()
      const vault = await createVault(organizationId)
      const milestone = vault.milestones[0]

      await recordMilestoneApproval(milestone.id, 'outbox-test-verifier', 'approved')
      await db.transaction(async (trx) => {
        await trx('vaults').where({ id: vault.id }).update({ status: 'active' })
        const result = await transitionVaultStatus(trx, vault.id, 'completed')
        expect(result.success).toBe(true)
      })

      const rows = await db('vault_outbox')
        .whereRaw("payload->'data'->>'vaultId' = ?", [vault.id])
        .orderBy('created_at', 'asc')
      expect(rows.map((row: { event_type: string }) => row.event_type)).toEqual([
        'vault.created',
        'milestone.approved',
        'vault.completed',
      ])
    })

    test('rolls back the cancellation state and outbox insert when its audit write fails', async () => {
      const organizationId = await createOrganization()
      const vault = await createVault(organizationId)
      await db('vault_outbox')
        .whereRaw("payload->'data'->>'vaultId' = ?", [vault.id])
        .delete()

      // PostgreSQL rejects a NUL byte in text. The audit insert happens after
      // the state update and outbox append, so this exercises transaction rollback.
      await expect(cancelVaultById(vault.id, '\u0000')).rejects.toThrow()

      const persistedVault = await db('vaults').where({ id: vault.id }).first()
      expect(persistedVault.status).toBe('draft')
      const rows = await db('vault_outbox')
        .whereRaw("payload->'data'->>'vaultId' = ?", [vault.id])
      expect(rows).toHaveLength(0)
    })

    test('does not create undeliverable outbox rows for vaults without an organization', async () => {
      const vault = await createVault()

      expect(await db('vault_outbox')
        .whereRaw("payload->'data'->>'vaultId' = ?", [vault.id])).toHaveLength(0)

      const cancelled = await cancelVaultById(vault.id)
      expect('error' in cancelled).toBe(false)
      expect(await db('vault_outbox')
        .whereRaw("payload->'data'->>'vaultId' = ?", [vault.id])).toHaveLength(0)
    })

    test('does not append an event when organizationId is absent', async () => {
      const vaultId = randomUUID()
      const result = await db.transaction((trx) => appendVaultOutboxEvent(trx, {
        eventType: 'vault.created',
        organizationId: null,
        data: { vaultId },
      }))

      expect(result).toBeNull()
      expect(await db('vault_outbox')).toHaveLength(0)
    })

    test('rolls back an appended event when the surrounding transaction fails', async () => {
      const vaultId = randomUUID()
      const organizationId = await createOrganization()

      await expect(db.transaction(async (trx) => {
        await appendVaultOutboxEvent(trx, {
          eventType: 'vault.created',
          organizationId,
          data: { vaultId },
        })
        throw new Error('force transaction rollback')
      })).rejects.toThrow('force transaction rollback')

      expect(await db('vault_outbox')).toHaveLength(0)
    })
  })
} else {
  describe.skip('vault transactional outbox producers (requires TEST_DATABASE_URL)', () => {
    test('requires an isolated PostgreSQL test database', () => undefined)
  })
}
