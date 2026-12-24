import './helpers/useTestDatabaseUrl.js'
import express from 'express'
import request from 'supertest'
import { describe, it, expect, beforeAll, afterAll, beforeEach } from '@jest/globals'
import type { Knex } from 'knex'
import { setupTestDatabase, teardownTestDatabase } from './helpers/testDatabase.js'
import { generateValidToken } from './helpers/rbacTestUtils.js'
import { UserRole } from '../types/user.js'

const hasTestDatabase = Boolean(process.env.TEST_DATABASE_URL)
const describeDb = hasTestDatabase ? describe : describe.skip

const { default: appDb, pool: appPool } = await import('../db/index.js')
const { requireOrgAccess, requireOrgRole } = await import('../middleware/orgAuth.js')
const { getEffectiveOrgMembership, getOrgMembership } = await import('../services/membership.js')
const { graphqlRouter } = await import('../routes/graphql.js')
const { errorHandler } = await import('../middleware/errorHandler.js')

const ORG_ID = '11111111-1111-4111-8111-111111111111'
const TEAM_ID = '22222222-2222-4222-8222-222222222222'
const MEMBER_USER_ID = 'user-org-member'
const TEAM_ADMIN_USER_ID = 'user-team-admin'
const NON_MEMBER_USER_ID = 'user-non-member'

function buildTestApp() {
  const app = express()
  app.use(express.json())

  // Injects authenticated user from x-test-user-id header for middleware tests
  const injectUser: express.RequestHandler = (req, _res, next) => {
    const uid = req.header('x-test-user-id')
    if (uid) {
      ;(req as any).user = { userId: uid, role: UserRole.USER }
    }
    next()
  }

  app.get(
    '/orgs/:orgId/member-only',
    injectUser,
    requireOrgAccess('member', 'admin', 'owner'),
    (_req, res) => {
      res.status(200).json({ ok: true })
    },
  )

  app.get(
    '/orgs/:orgId/admin-only',
    injectUser,
    requireOrgAccess('admin', 'owner'),
    (_req, res) => {
      res.status(200).json({ ok: true })
    },
  )

  app.get(
    '/orgs/:orgId/role-admin',
    injectUser,
    requireOrgRole(['owner', 'admin']),
    (_req, res) => {
      res.status(200).json({ ok: true })
    },
  )

  app.use('/api/organizations/:orgId/graphql', graphqlRouter)
  app.use(errorHandler)
  return app
}

describeDb('Org authorization against real Postgres memberships table', () => {
  let testDb: Knex
  const app = buildTestApp()

  beforeAll(async () => {
    testDb = await setupTestDatabase()
  })

  afterAll(async () => {
    if (testDb) {
      await testDb('memberships').delete()
      await testDb('teams').delete()
      await testDb('organizations').delete()
      await teardownTestDatabase(testDb)
    }
    await appDb.destroy()
    await appPool.end()
  })

  beforeEach(async () => {
    await testDb('memberships').delete()
    await testDb('teams').delete()
    await testDb('organizations').delete()

    await testDb('organizations').insert({
      id: ORG_ID,
      name: 'Test Org',
      slug: 'test-org',
    })

    await testDb('teams').insert({
      id: TEAM_ID,
      name: 'Core Team',
      slug: 'core-team',
      organization_id: ORG_ID,
    })

    await testDb('memberships').insert([
      {
        user_id: MEMBER_USER_ID,
        organization_id: ORG_ID,
        team_id: null,
        role: 'member',
      },
      // User has both an org-level 'member' row and a team-level 'admin' row
      {
        user_id: TEAM_ADMIN_USER_ID,
        organization_id: ORG_ID,
        team_id: null,
        role: 'member',
      },
      {
        user_id: TEAM_ADMIN_USER_ID,
        organization_id: ORG_ID,
        team_id: TEAM_ID,
        role: 'admin',
      },
    ])
  })

  it('passes requireOrgAccess("member") for a seeded member row in memberships', async () => {
    const res = await request(app)
      .get(`/orgs/${ORG_ID}/member-only`)
      .set('x-test-user-id', MEMBER_USER_ID)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true })
  })

  it('passes requireOrgAccess("admin") for a team-level admin grant (highest role wins)', async () => {
    const res = await request(app)
      .get(`/orgs/${ORG_ID}/admin-only`)
      .set('x-test-user-id', TEAM_ADMIN_USER_ID)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true })
  })

  it('passes requireOrgRole(["owner", "admin"]) for a team-level admin grant', async () => {
    const res = await request(app)
      .get(`/orgs/${ORG_ID}/role-admin`)
      .set('x-test-user-id', TEAM_ADMIN_USER_ID)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true })
  })

  it('returns 403 for a non-member', async () => {
    const res = await request(app)
      .get(`/orgs/${ORG_ID}/member-only`)
      .set('x-test-user-id', NON_MEMBER_USER_ID)

    expect(res.status).toBe(403)
  })

  it('getEffectiveOrgMembership and getOrgMembership resolve highest role from memberships', async () => {
    const effective = await getEffectiveOrgMembership(ORG_ID, TEAM_ADMIN_USER_ID)
    expect(effective?.role).toBe('admin')

    const legacyAlias = await getOrgMembership(ORG_ID, MEMBER_USER_ID)
    expect(legacyAlias?.role).toBe('member')

    const missing = await getEffectiveOrgMembership(ORG_ID, NON_MEMBER_USER_ID)
    expect(missing).toBeNull()
  })

  it('POST /api/organizations/:orgId/graphql returns 200 for a seeded member', async () => {
    const token = generateValidToken({
      userId: MEMBER_USER_ID,
      role: UserRole.USER,
    })

    const res = await request(app)
      .post(`/api/organizations/${ORG_ID}/graphql`)
      .set('Authorization', `Bearer ${token}`)
      .send({ query: '{ __typename }' })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ data: { __typename: 'Query' } })
  })
})
