// Evidence submission tests for milestone evidence endpoint.
import { describe, test, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import request from 'supertest'
import { createApp } from '../index.mjs'
import { MemoryStore, PgStore, resetStore } from '../../apilib/store.mjs'
import { resetMemoryBuckets } from '../../apilib/rateLimit.mjs'

const CREATOR = 'GBVAQKGA5P4TIZSZJBS5AW3XNJOTYG6I3Y5CLIGCBBUZDHMVF7YE7XCQ'
const VERIFIER = 'GDLYZ73G3GEF36HBLEBFXOXAP5IXJDRQCRG47JCKR4XAXNOFCU44NZT2'

async function setupVault(app) {
  const now = Date.now()
  const res = await request(app)
    .post('/api/vaults')
    .send({
      name: 'Evidence Test Vault',
      creator: CREATOR,
      verifier: VERIFIER,
      amount: 1000,
      startDate: new Date(now + 60_000).toISOString(),
      endDate: new Date(now + 30 * 86_400_000).toISOString(),
      successDestination: CREATOR,
      failureDestination: VERIFIER,
      milestones: [
        { title: 'Milestone 1', amount: 500, dueDate: new Date(now + 10 * 86_400_000).toISOString() },
        { title: 'Milestone 2', amount: 500, dueDate: new Date(now + 20 * 86_400_000).toISOString() },
      ],
    })
  assert.equal(res.status, 201)
  return { vaultId: res.body.data.id, milestones: res.body.data.milestones }
}

function runTests(storeName, createGetStore) {
  describe(`Evidence submission (${storeName})`, () => {
    let app

    beforeEach(async () => {
      await resetStore()
      resetMemoryBuckets()
      app = createApp(createGetStore())
    })

    test('valid evidence from creator returns 201 and appears in vault detail', async () => {
      const { vaultId, milestones } = await setupVault(app)
      const mid = milestones[0].id

      const res = await request(app)
        .post(`/api/vaults/${vaultId}/milestones/${mid}/evidence`)
        .send({
          submitter: CREATOR,
          url: 'https://example.com/proof.pdf',
          sha256: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
          note: 'MVP deployed',
        })

      assert.equal(res.status, 201)
      assert.equal(res.body.data.url, 'https://example.com/proof.pdf')
      assert.equal(res.body.data.sha256, '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08')
      assert.equal(res.body.data.note, 'MVP deployed')
      assert.equal(res.body.data.submittedBy, CREATOR)
      assert.equal(res.body.data.verified, false)

      const detailRes = await request(app).get(`/api/vaults/${vaultId}`)
      assert.equal(detailRes.status, 200)
      const m = detailRes.body.data.milestones.find((x) => x.id === mid)
      assert.equal(m.evidence.length, 1)
      assert.equal(m.evidence[0].sha256, '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08')
      assert.equal(m.latestEvidenceHash, '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08')
    })

    test('rejects non-creator submitter with 403', async () => {
      const { vaultId, milestones } = await setupVault(app)
      const res = await request(app)
        .post(`/api/vaults/${vaultId}/milestones/${milestones[0].id}/evidence`)
        .send({
          submitter: VERIFIER,
          url: 'https://example.com/proof.pdf',
          sha256: 'a'.repeat(64),
        })
      assert.equal(res.status, 403)
    })

    test('returns 403 rather than 400 when submitter is not creator even with invalid payload', async () => {
      const { vaultId, milestones } = await setupVault(app)
      const res = await request(app)
        .post(`/api/vaults/${vaultId}/milestones/${milestones[0].id}/evidence`)
        .send({
          submitter: VERIFIER,
          url: 'http://example.com/proof.pdf',
          sha256: 'not-hex',
        })
      assert.equal(res.status, 403)
      assert.ok(res.body.details.some((d) => d.includes('creator')))
    })

    test('vault not active returns 409', async () => {
      const { vaultId, milestones } = await setupVault(app)
      await request(app)
        .post(`/api/vaults/${vaultId}/fail`)
        .send({ verifier: VERIFIER })

      const res = await request(app)
        .post(`/api/vaults/${vaultId}/milestones/${milestones[0].id}/evidence`)
        .send({
          submitter: CREATOR,
          url: 'https://example.com/proof.pdf',
          sha256: 'a'.repeat(64),
        })
      assert.equal(res.status, 409)
    })

    test('completed milestone returns 409', async () => {
      const { vaultId, milestones } = await setupVault(app)
      const mid = milestones[0].id
      await request(app)
        .post(`/api/vaults/${vaultId}/milestones/${mid}/validate`)
        .send({ verifier: VERIFIER })

      const res = await request(app)
        .post(`/api/vaults/${vaultId}/milestones/${mid}/evidence`)
        .send({
          submitter: CREATOR,
          url: 'https://example.com/proof.pdf',
          sha256: 'a'.repeat(64),
        })
      assert.equal(res.status, 409)
    })

    test('unknown milestone returns 404', async () => {
      const { vaultId } = await setupVault(app)
      const res = await request(app)
        .post(`/api/vaults/${vaultId}/milestones/fake-milestone/evidence`)
        .send({
          submitter: CREATOR,
          url: 'https://example.com/proof.pdf',
          sha256: 'a'.repeat(64),
        })
      assert.equal(res.status, 404)
    })

    test('http:// URL returns 400', async () => {
      const { vaultId, milestones } = await setupVault(app)
      const res = await request(app)
        .post(`/api/vaults/${vaultId}/milestones/${milestones[0].id}/evidence`)
        .send({
          submitter: CREATOR,
          url: 'http://example.com/proof.pdf',
          sha256: 'a'.repeat(64),
        })
      assert.equal(res.status, 400)
      assert.equal(res.body.details.some((d) => d.includes('HTTPS')), true)
    })

    test('over-long URL returns 400', async () => {
      const { vaultId, milestones } = await setupVault(app)
      const res = await request(app)
        .post(`/api/vaults/${vaultId}/milestones/${milestones[0].id}/evidence`)
        .send({
          submitter: CREATOR,
          url: 'https://example.com/' + 'x'.repeat(2050),
          sha256: 'a'.repeat(64),
        })
      assert.equal(res.status, 400)
      assert.equal(res.body.details.some((d) => d.includes('2048')), true)
    })

    test('non-hex sha256 returns 400', async () => {
      const { vaultId, milestones } = await setupVault(app)
      const res = await request(app)
        .post(`/api/vaults/${vaultId}/milestones/${milestones[0].id}/evidence`)
        .send({
          submitter: CREATOR,
          url: 'https://example.com/proof.pdf',
          sha256: 'xyz' + 'a'.repeat(61),
        })
      assert.equal(res.status, 400)
      assert.equal(res.body.details.some((d) => d.includes('hexadecimal')), true)
    })

    test('short sha256 returns 400', async () => {
      const { vaultId, milestones } = await setupVault(app)
      const res = await request(app)
        .post(`/api/vaults/${vaultId}/milestones/${milestones[0].id}/evidence`)
        .send({
          submitter: CREATOR,
          url: 'https://example.com/proof.pdf',
          sha256: 'a'.repeat(32),
        })
      assert.equal(res.status, 400)
    })

    test('rejects note over 1000 chars with 400', async () => {
      const { vaultId, milestones } = await setupVault(app)
      const res = await request(app)
        .post(`/api/vaults/${vaultId}/milestones/${milestones[0].id}/evidence`)
        .send({
          submitter: CREATOR,
          url: 'https://example.com/proof.pdf',
          sha256: 'a'.repeat(64),
          note: 'x'.repeat(1001),
        })
      assert.equal(res.status, 400)
      assert.equal(res.body.details.some((d) => d.includes('1000')), true)
    })

    test('multiple submissions kept as history', async () => {
      const { vaultId, milestones } = await setupVault(app)
      const mid = milestones[0].id

      for (let i = 0; i < 3; i++) {
        await request(app)
          .post(`/api/vaults/${vaultId}/milestones/${mid}/evidence`)
          .send({
            submitter: CREATOR,
            url: `https://example.com/proof${i}.pdf`,
            sha256: `${'a'.repeat(63)}${i}`,
          })
      }

      const detailRes = await request(app).get(`/api/vaults/${vaultId}`)
      const m = detailRes.body.data.milestones.find((x) => x.id === mid)
      assert.equal(m.evidence.length, 3)
      assert.equal(m.evidence[0].url, 'https://example.com/proof2.pdf')
      assert.equal(m.latestEvidenceHash, `${'a'.repeat(63)}2`)
    })

    test('evidence creates activity log entry with type evidence and milestone amount', async () => {
      const { vaultId, milestones } = await setupVault(app)
      await request(app)
        .post(`/api/vaults/${vaultId}/milestones/${milestones[0].id}/evidence`)
        .send({
          submitter: CREATOR,
          url: 'https://example.com/proof.pdf',
          sha256: 'a'.repeat(64),
        })

      const actRes = await request(app).get(`/api/vaults/${vaultId}`)
      const evidenceActivity = actRes.body.data.activity.find((a) => a.type === 'evidence')
      assert.ok(evidenceActivity)
      assert.equal(Number(evidenceActivity.amount), Number(milestones[0].amount))
      assert.ok(evidenceActivity.memo.includes('Evidence submitted'))
    })
  })
}

runTests('memory', () => {
  const store = new MemoryStore()
  return async () => store
})

if (process.env.DATABASE_URL) {
  const pg = await import('pg')
  const pool = new pg.default.Pool({ connectionString: process.env.DATABASE_URL })
  runTests('postgres', () => async () => new PgStore(pool))
  after(async () => { await pool.end() })
}
