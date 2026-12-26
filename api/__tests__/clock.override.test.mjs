import test from 'node:test'
import assert from 'node:assert/strict'
import request from 'supertest'
import { allowClockOverride, createApp, resolveNow } from '../index.mjs'
import { getStore } from '../../apilib/store.mjs'

const creator = 'GBVAQKGA5P4TIZSZJBS5AW3XNJOTYG6I3Y5CLIGCBBUZDHMVF7YE7XCQ'
const verifier = 'GDLYZ73G3GEF36HBLEBFXOXAP5IXJDRQCRG47JCKR4XAXNOFCU44NZT2'

async function createPastDueVault(store) {
  const now = Date.now()
  const startDate = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString()
  const dueDate = new Date(now - 24 * 60 * 60 * 1000).toISOString()
  const endDate = new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString()
  const id = `vault-clock-${Math.random().toString(16).slice(2, 10)}`
  const milestoneId = `${id}-m1`

  await store.createVault({
    id,
    name: 'Clock Override Test Vault',
    creator,
    verifier,
    amount: 1000,
    status: 'active',
    onchainStatus: null,
    startDate,
    endDate,
    successDestination: creator,
    failureDestination: verifier,
    createdAt: startDate,
    updatedAt: startDate,
    milestones: [
      {
        id: milestoneId,
        title: 'Past Due Milestone',
        amount: 1000,
        dueDate,
        status: 'pending',
      },
    ],
  })

  return { id, milestoneId, beforeDueDate: new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString() }
}

test('allowClockOverride(env)', () => {
  assert.equal(allowClockOverride({ NODE_ENV: 'test' }), true)
  assert.equal(allowClockOverride({ ALLOW_TEST_CLOCK: '1' }), true)
  assert.equal(allowClockOverride({ NODE_ENV: 'development', ALLOW_TEST_CLOCK: '1' }), true)
  assert.equal(allowClockOverride({ NODE_ENV: 'production' }), false)
  assert.equal(allowClockOverride({ NODE_ENV: 'production', ALLOW_TEST_CLOCK: '1' }), false)
  assert.equal(allowClockOverride({ NODE_ENV: 'development' }), false)
  assert.equal(allowClockOverride({}), false)
})

test('resolveNow(req, env) honors req._now even in production', () => {
  const fixed = '2026-06-01T12:00:00.000Z'
  const resolved = resolveNow({ _now: fixed, query: {}, headers: {} }, { NODE_ENV: 'production' })
  assert.equal(resolved.error, undefined)
  assert.equal(resolved.now.toISOString(), fixed)
})

test('Clock override enforcement in deployed API routes', async (t) => {
  const store = await getStore()
  const prodApp = createApp(getStore, { NODE_ENV: 'production' })
  const prodWithFlagApp = createApp(getStore, { NODE_ENV: 'production', ALLOW_TEST_CLOCK: '1' })
  const testApp = createApp(getStore, { NODE_ENV: 'test' })

  await t.test('production ignores x-test-now and rejects past-due milestone with 409', async () => {
    const { id, milestoneId, beforeDueDate } = await createPastDueVault(store)

    const res = await request(prodApp)
      .post(`/api/vaults/${id}/milestones/${milestoneId}/validate`)
      .set('x-test-now', beforeDueDate)
      .send({ verifier })

    assert.equal(res.status, 409)
    assert.equal(res.body.error, 'Milestone due date has passed')
  })

  await t.test('production refuses ALLOW_TEST_CLOCK=1 and ignores ?now=', async () => {
    const { id, milestoneId, beforeDueDate } = await createPastDueVault(store)

    const res = await request(prodWithFlagApp)
      .post(`/api/vaults/${id}/milestones/${milestoneId}/validate?now=${encodeURIComponent(beforeDueDate)}`)
      .send({ verifier })

    assert.equal(res.status, 409)
    assert.equal(res.body.error, 'Milestone due date has passed')
  })

  await t.test('test env rejects unparseable ?now= with 400 on validate', async () => {
    const { id, milestoneId } = await createPastDueVault(store)

    const res = await request(testApp)
      .post(`/api/vaults/${id}/milestones/${milestoneId}/validate?now=not-a-date`)
      .send({ verifier })

    assert.equal(res.status, 400)
    assert.equal(res.body.error, 'now must be an ISO-8601 timestamp')
  })

  await t.test('test env rejects unparseable x-test-now with 400 on validate', async () => {
    const { id, milestoneId } = await createPastDueVault(store)

    const res = await request(testApp)
      .post(`/api/vaults/${id}/milestones/${milestoneId}/validate`)
      .set('x-test-now', 'not-a-date')
      .send({ verifier })

    assert.equal(res.status, 400)
    assert.equal(res.body.error, 'now must be an ISO-8601 timestamp')
  })

  await t.test('test env honors valid x-test-now before dueDate', async () => {
    const { id, milestoneId, beforeDueDate } = await createPastDueVault(store)

    const res = await request(testApp)
      .post(`/api/vaults/${id}/milestones/${milestoneId}/validate`)
      .set('x-test-now', beforeDueDate)
      .send({ verifier })

    assert.equal(res.status, 200)
    assert.equal(res.body.data.milestones[0].status, 'completed')
  })

  await t.test('cron expire-vaults rejects invalid ?now= in test env and ignores it in production', async () => {
    const originalSecret = process.env.CRON_SECRET
    process.env.CRON_SECRET = 'clock-override-cron-secret'
    t.after(() => {
      if (originalSecret === undefined) delete process.env.CRON_SECRET
      else process.env.CRON_SECRET = originalSecret
    })

    const resTest = await request(testApp)
      .get('/api/cron/expire-vaults?now=not-a-date')
      .set('Authorization', 'Bearer clock-override-cron-secret')
    assert.equal(resTest.status, 400)
    assert.equal(resTest.body.error, 'now must be an ISO-8601 timestamp')

    const resProd = await request(prodApp)
      .get('/api/cron/expire-vaults?now=not-a-date')
      .set('Authorization', 'Bearer clock-override-cron-secret')
    assert.equal(resProd.status, 200)
  })
})
