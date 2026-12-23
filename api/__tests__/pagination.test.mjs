// Cursor pagination tests for GET /vaults and GET /transactions.
// Runs under node:test (npm run test:api) for both MemoryStore and PgStore.
import test, { describe, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import request from 'supertest'
import { randomUUID } from 'node:crypto'
import { createApp } from '../index.mjs'
import { MemoryStore, PgStore } from '../../apilib/store.mjs'
import { encodeCursor, decodeCursor, parseLimit } from '../../apilib/pagination.mjs'
import { truncateDb, closeTestPool } from './helpers/db.mjs'

const CREATOR = 'GBVAQKGA5P4TIZSZJBS5AW3XNJOTYG6I3Y5CLIGCBBUZDHMVF7YE7XCQ'
const VERIFIER = 'GDLYZ73G3GEF36HBLEBFXOXAP5IXJDRQCRG47JCKR4XAXNOFCU44NZT2'

/**
 * Seed vault rows directly through the store so tests never depend on demo
 * data and always create more than one page.
 */
async function seedVaults(store, count) {
  const baseTime = new Date('2026-01-01T00:00:00.000Z').getTime()
  const vaults = []

  for (let i = 0; i < count; i++) {
    const createdAt = new Date(baseTime + i * 60000).toISOString()
    const id = `vault-${String(i).padStart(8, '0')}`
    const vault = {
      id,
      name: `Vault ${i}`,
      creator: CREATOR,
      verifier: VERIFIER,
      amount: String(1000 + i),
      startDate: createdAt,
      endDate: new Date(baseTime + i * 60000 + 86400000).toISOString(),
      successDestination: CREATOR,
      failureDestination: VERIFIER,
      status: 'active',
      createdAt,
      milestones: [
        {
          id: `${id}-m0`,
          vaultId: id,
          title: `Milestone ${i}`,
          amount: String(1000 + i),
          dueDate: createdAt,
          status: 'pending',
          sortOrder: 0,
        },
      ],
    }
    await store.createVault(vault)
    vaults.push(vault)
  }

  return vaults
}

async function seedActivity(store, vaults) {
  for (const vault of vaults) {
    await store.addActivity({
      id: randomUUID(),
      type: 'create',
      vaultId: vault.id,
      amount: vault.amount,
      status: 'confirmed',
      hash: 'a'.repeat(64),
      memo: 'Vault created',
      createdAt: vault.createdAt,
      ledger: null,
    })
  }
}

describe('Pagination helpers', () => {
  test('encodeCursor and decodeCursor round-trip', () => {
    const timestamp = '2026-04-01T12:00:00.000Z'
    const id = 'vault-abc123'
    const cursor = encodeCursor(timestamp, id)
    assert.ok(cursor)
    const decoded = decodeCursor(cursor)
    assert.equal(decoded.timestamp, timestamp)
    assert.equal(decoded.id, id)
  })

  test('decodeCursor rejects malformed input', () => {
    assert.equal(decodeCursor('notbase64url!!'), null)
    assert.equal(decodeCursor(Buffer.from('test', 'utf8').toString('base64url')), null) // valid base64, wrong shape
    assert.equal(
      decodeCursor(Buffer.from(JSON.stringify({ timestamp: '2026-01-01T00:00:00.000Z', id: 'vault-1' }), 'utf8').toString('base64url')),
      null,
    )
    assert.equal(decodeCursor(''), null)
    assert.equal(decodeCursor(null), null)
  })

  test('decodeCursor rejects invalid timestamp', () => {
    const bad = Buffer.from('invalid-date|vault-123', 'utf8').toString('base64url')
    assert.equal(decodeCursor(bad), null)
  })

  test('decodeCursor rejects injection attempts', () => {
    const injection = Buffer.from('2026-01-01T00:00:00.000Z|vault-123; DROP TABLE vaults', 'utf8').toString('base64url')
    assert.equal(decodeCursor(injection), null)
  })

  test('parseLimit validates range', () => {
    assert.equal(parseLimit('25'), 25)
    assert.equal(parseLimit('1'), 1)
    assert.equal(parseLimit('100'), 100)
    assert.equal(parseLimit('0'), null)
    assert.equal(parseLimit('101'), null)
    assert.equal(parseLimit('abc'), null)
    assert.equal(parseLimit('-5'), null)
  })
})

function runTests(storeName, createStore) {
  describe(`Pagination (${storeName})`, () => {
    let store
    let app

    beforeEach(async () => {
      if (storeName === 'postgres') await truncateDb()
      store = await createStore()
      app = createApp(async () => store)
    })

    test('default limit returns 25 items with nextCursor when more exist', async () => {
      await seedVaults(store, 30)

      const res = await request(app).get('/api/vaults')
      assert.equal(res.status, 200)
      assert.equal(res.body.data.length, 25)
      assert.equal(res.body.count, 25)
      assert.equal(res.body.page.limit, 25)
      assert.ok(res.body.page.nextCursor)
    })

    test('following nextCursor returns remaining items', async () => {
      await seedVaults(store, 30)

      const page1 = await request(app).get('/api/vaults?limit=10')
      const body1 = page1.body
      assert.equal(body1.data.length, 10)
      assert.ok(body1.page.nextCursor)

      const page2 = await request(app).get(`/api/vaults?limit=10&cursor=${body1.page.nextCursor}`)
      const body2 = page2.body
      assert.equal(body2.data.length, 10)
      assert.ok(body2.page.nextCursor)

      const page3 = await request(app).get(`/api/vaults?limit=10&cursor=${body2.page.nextCursor}`)
      const body3 = page3.body
      assert.equal(body3.data.length, 10)
      assert.equal(body3.page.nextCursor, null)
    })

    test('pagination returns items in descending (createdAt, id) order', async () => {
      await seedVaults(store, 50)

      const allItems = []
      let cursor = null

      for (let i = 0; i < 5; i++) {
        const url = cursor ? `/api/vaults?limit=10&cursor=${cursor}` : '/api/vaults?limit=10'
        const res = await request(app).get(url)
        assert.equal(res.status, 200)
        allItems.push(...res.body.data)
        cursor = res.body.page.nextCursor
        if (!cursor) break
      }

      assert.equal(allItems.length, 50)

      for (let i = 1; i < allItems.length; i++) {
        const prev = allItems[i - 1]
        const curr = allItems[i]
        const cmp = prev.createdAt.localeCompare(curr.createdAt)
        if (cmp === 0) {
          assert.ok(prev.id > curr.id)
        } else {
          assert.ok(cmp > 0)
        }
      }
    })

    test('pages through 55 vaults with limit 20 without duplicates or gaps', async () => {
      const seeded = await seedVaults(store, 55)
      const seenIds = new Set()
      let cursor = null
      let pages = 0

      for (let i = 0; i < 10; i++) {
        const url = cursor ? `/api/vaults?limit=20&cursor=${cursor}` : '/api/vaults?limit=20'
        const res = await request(app).get(url)
        assert.equal(res.status, 200)
        pages += 1

        for (const vault of res.body.data) {
          assert.equal(seenIds.has(vault.id), false, `duplicate vault id across pages: ${vault.id}`)
          seenIds.add(vault.id)
        }

        cursor = res.body.page.nextCursor
        if (!cursor) break
      }

      assert.equal(pages, 3)
      assert.equal(seenIds.size, 55)
      const expectedIds = new Set(seeded.map((v) => v.id))
      assert.deepEqual([...seenIds].sort(), [...expectedIds].sort())
    })

    test('limit=0 returns 400', async () => {
      const res = await request(app).get('/api/vaults?limit=0')
      assert.equal(res.status, 400)
    })

    test('limit=101 returns 400 with the bounded-limit message', async () => {
      const res = await request(app).get('/api/vaults?limit=101')
      assert.equal(res.status, 400)
      assert.equal(res.body.error, 'limit must be an integer between 1 and 100')
    })

    test('limit=abc returns 400', async () => {
      const res = await request(app).get('/api/vaults?limit=abc')
      assert.equal(res.status, 400)
    })

    test('rejects tampered cursor with 400', async () => {
      const res = await request(app).get('/api/vaults?cursor=invalid!!!')
      assert.equal(res.status, 400)
      assert.equal(res.body.error, 'Invalid cursor')
    })

    test('rejects malformed cursor shapes with 400', async () => {
      const badBase64 = await request(app).get('/api/vaults?cursor=notbase64url!!')
      assert.equal(badBase64.status, 400)

      const wrongJson = Buffer.from(JSON.stringify({ nope: 'shape' }), 'utf8').toString('base64url')
      const wrongShape = await request(app).get(`/api/vaults?cursor=${wrongJson}`)
      assert.equal(wrongShape.status, 400)

      const badDate = Buffer.from('not-a-date|vault-1', 'utf8').toString('base64url')
      const invalidDate = await request(app).get(`/api/vaults?cursor=${badDate}`)
      assert.equal(invalidDate.status, 400)
    })

    test('rejects malformed transaction cursor with 400', async () => {
      const res = await request(app).get('/api/transactions?cursor=invalid!!!')
      assert.equal(res.status, 400)
      assert.equal(res.body.error, 'Invalid cursor')
    })

    test('last page has nextCursor: null', async () => {
      await seedVaults(store, 10)

      const res = await request(app).get('/api/vaults?limit=20')
      assert.equal(res.body.data.length, 10)
      assert.equal(res.body.page.nextCursor, null)
    })

    test('filters work with pagination', async () => {
      await seedVaults(store, 30)

      const res = await request(app).get(`/api/vaults?creator=${CREATOR}&limit=15`)
      assert.equal(res.status, 200)
      assert.equal(res.body.data.length, 15)
      assert.ok(res.body.page.nextCursor)
    })

    test('/transactions pagination works', async () => {
      const vaults = await seedVaults(store, 30)
      await seedActivity(store, vaults)

      const res = await request(app).get('/api/transactions?limit=10')
      assert.equal(res.status, 200)
      assert.equal(res.body.data.length, 10)
      assert.ok(res.body.page)
      assert.equal(res.body.page.limit, 10)
      assert.ok(res.body.page.nextCursor)
    })

    test('/transactions vaultId filter with pagination', async () => {
      const vaults = await seedVaults(store, 5)
      await seedActivity(store, vaults)
      const vaultId = vaults[0].id

      const res = await request(app).get(`/api/transactions?vaultId=${vaultId}&limit=10`)
      assert.equal(res.status, 200)
      assert.ok(res.body.data.length >= 1)
      for (const item of res.body.data) {
        assert.equal(item.vaultId, vaultId)
      }
    })

    test('vault detail still returns activity without pagination params', async () => {
      const vaults = await seedVaults(store, 1)
      await seedActivity(store, vaults)

      const res = await request(app).get(`/api/vaults/${vaults[0].id}`)
      assert.equal(res.status, 200)
      assert.ok(Array.isArray(res.body.data.activity))
      assert.equal(res.body.data.activity.length, 1)
    })
  })
}

runTests('memory', async () => {
  const store = new MemoryStore()
  // Drop demo seed data so each assertion counts only the vaults seeded here.
  store.vaults = []
  store.activity = []
  return store
})

if (process.env.DATABASE_URL) {
  const pg = (await import('pg')).default
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
  runTests('postgres', async () => new PgStore(pool))
  after(async () => {
    await pool.end().catch(() => {})
    await closeTestPool()
  })
} else {
  test('Pagination (postgres) - skipped when DATABASE_URL is unset', { skip: 'DATABASE_URL is not set' }, () => {})
}
