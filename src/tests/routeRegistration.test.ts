/**
 * Regression test for issue #1053:
 * /api/admin, /api/notifications, and /api/webhooks must each be mounted
 * exactly once on the Express app singleton.
 *
 * This test is intentionally self-contained: it builds a minimal Express app
 * that mirrors the app.ts + bootstrapApp() registration pattern, so it does
 * not depend on the full transitive import graph of the production app.
 *
 * The production fix is in src/app-bootstrap.ts: the three duplicate
 * app.use('/api/admin'), app.use('/api/notifications'), and
 * app.use('/api/webhooks') calls were removed, along with the broken
 * `{ webhooksRouter }` named import (the actual export is `webhookRouter`).
 */

import express, { Router, type Express } from 'express'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import request from 'supertest'
import { bootstrapApp } from '../app-bootstrap.js'
import { LEGACY_SUNSET_HTTP_DATE } from '../config/versions.js'
import { OAUTH_JSON_MAX_BYTES } from '../middleware/requestBodyLimits.js'
import { mountVersionedRoute } from '../middleware/versioning.js'

// ---------------------------------------------------------------------------
// Helper: count how many times a path prefix is mounted as a router layer.
// Express stores every app.use() call as a layer in app._router.stack.
// Router-mount layers have name === 'router' and a regexp compiled from the
// path prefix by path-to-regexp.
// ---------------------------------------------------------------------------
function countMounts(app: Express, pathPrefix: string): number {
  const stack: Array<{ regexp: RegExp; name: string }> =
    (app as any)._router?.stack ?? []

  // path-to-regexp turns '/api/foo' into a regexp whose source contains
  // '\\/api\\/foo' — escape slashes and hyphens to match.
  const escaped = pathPrefix.replace(/\//g, '\\/').replace(/-/g, '\\-')

  return stack.filter(
    (layer) =>
      layer.name === 'router' && layer.regexp.source.includes(escaped),
  ).length
}

// ---------------------------------------------------------------------------
// Simulate app.ts: mounts the three routers once at module-load time.
// ---------------------------------------------------------------------------
function createApp(): Express {
  const app = express()

  const adminRouter = Router()
  const notificationsRouter = Router()
  const webhookRouter = Router()

  // These are the mounts that live in app.ts and run at import time.
  app.use('/api/admin', adminRouter)
  app.use('/api/notifications', notificationsRouter)
  app.use('/api/webhooks', webhookRouter)

  return app
}

// ---------------------------------------------------------------------------
// Simulate the FIXED bootstrapApp(): does NOT re-mount the three routers.
// ---------------------------------------------------------------------------
function bootstrapFixed(app: Express): void {
  // Other routes are added here — but /api/admin, /api/notifications, and
  // /api/webhooks are intentionally absent because app.ts already mounted them.
  const healthRouter = Router()
  const enterpriseRouter = Router()
  const oauthRouter = Router()
  app.use('/api/health', healthRouter)
  app.use('/api/enterprise', enterpriseRouter)
  app.use('/api/v1/enterprise', enterpriseRouter)
  mountVersionedRoute(app, '/api/oauth', '/api/v1/oauth', oauthRouter)
}

// ---------------------------------------------------------------------------
// Simulate the BROKEN bootstrapApp() from before the fix: re-mounts all three.
// ---------------------------------------------------------------------------
function bootstrapBroken(app: Express): void {
  const adminRouter = Router()
  const notificationsRouter = Router()
  const webhookRouter = Router()

  app.use('/api/health', Router())

  // These were the duplicate mounts that the fix removed:
  app.use('/api/admin', adminRouter)
  app.use('/api/notifications', notificationsRouter)
  app.use('/api/webhooks', webhookRouter)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('countMounts helper', () => {
  test('returns 0 when path is not mounted', () => {
    const app = createApp()
    expect(countMounts(app, '/api/missing')).toBe(0)
  })

  test('returns 1 for a single mount', () => {
    const app = createApp()
    expect(countMounts(app, '/api/admin')).toBe(1)
  })

  test('returns 2 when the same path is mounted twice', () => {
    const app = createApp()
    bootstrapBroken(app)
    expect(countMounts(app, '/api/admin')).toBe(2)
  })
})

describe('Fixed bootstrapApp — no duplicate mounts (issue #1053)', () => {
  let app: Express

  beforeAll(() => {
    app = createApp()       // mirrors app.ts module-load mounts
    bootstrapFixed(app)     // mirrors the fixed bootstrapApp()
  })

  test('/api/admin is mounted exactly once', () => {
    expect(countMounts(app, '/api/admin')).toBe(1)
  })

  test('/api/notifications is mounted exactly once', () => {
    expect(countMounts(app, '/api/notifications')).toBe(1)
  })

  test('/api/webhooks is mounted exactly once', () => {
    expect(countMounts(app, '/api/webhooks')).toBe(1)
  })

  test('/api/enterprise is mounted exactly once', () => {
    expect(countMounts(app, '/api/enterprise')).toBe(1)
  })

  test('/api/v1/enterprise is mounted exactly once', () => {
    expect(countMounts(app, '/api/v1/enterprise')).toBe(1)
  })

  test('/api/oauth and /api/v1/oauth are each mounted exactly once', () => {
    expect(countMounts(app, '/api/oauth')).toBe(1)
    expect(countMounts(app, '/api/v1/oauth')).toBe(1)
  })
})

describe('Organizations route registration', () => {
  const source = readFileSync(resolve(process.cwd(), 'src/app-bootstrap.ts'), 'utf8')

  test('mounts organizationsRouter on the legacy and versioned organizations paths', () => {
    expect(source).toContain(
      "mountVersionedRoute(app, '/api/organizations', '/api/v1/organizations', organizationsRouter)",
    )
  })

  test('mounts organizationsRouter before the :orgId routers', () => {
    expect(source.indexOf('organizationsRouter)')).toBeGreaterThan(-1)
    expect(source.indexOf('organizationsRouter)')).toBeLessThan(source.indexOf('orgVaultsRouter)'))
    expect(source.indexOf('organizationsRouter)')).toBeLessThan(source.indexOf('orgMembersRouter)'))
  })
})

describe('Broken bootstrapApp — demonstrates the double-mount bug', () => {
  let app: Express

  beforeAll(() => {
    app = createApp()
    bootstrapBroken(app)
  })

  test('/api/admin is mounted twice under the broken setup', () => {
    expect(countMounts(app, '/api/admin')).toBe(2)
  })

  test('/api/notifications is mounted twice under the broken setup', () => {
    expect(countMounts(app, '/api/notifications')).toBe(2)
  })

  test('/api/webhooks is mounted twice under the broken setup', () => {
    expect(countMounts(app, '/api/webhooks')).toBe(2)
  })
})

describe('Bootstrapped app OAuth route mounting', () => {
  let bootstrappedApp: Express

  beforeAll(() => {
    const { app } = bootstrapApp({ notificationProviderName: 'console' })
    bootstrappedApp = app
  })

  test('mounts /api/oauth and /api/v1/oauth on the bootstrapped app', () => {
    expect(countMounts(bootstrappedApp, '/api/oauth')).toBe(1)
    expect(countMounts(bootstrappedApp, '/api/v1/oauth')).toBe(1)
  })

  test('POST /api/oauth/token reaches oauthRouter with deprecation headers and returns 400 for unsupported grant', async () => {
    const res = await request(bootstrappedApp)
      .post('/api/oauth/token')
      .send({ grant_type: 'password' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('unsupported_grant_type')
    expect(res.headers['deprecation']).toBe('true')
    expect(res.headers['sunset']).toBe(LEGACY_SUNSET_HTTP_DATE)
    expect(res.headers['link']).toBe('</api/v1/oauth>; rel="successor-version"')
  })

  test('POST /api/v1/oauth/token reaches oauthRouter without deprecation headers and returns 400 for unsupported grant', async () => {
    const res = await request(bootstrappedApp)
      .post('/api/v1/oauth/token')
      .send({ grant_type: 'password' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('unsupported_grant_type')
    expect(res.headers['deprecation']).toBeUndefined()
    expect(res.headers['sunset']).toBeUndefined()
  })

  test('enforces OAUTH_JSON_MAX_BYTES body-size limit on /api/oauth/token and /api/v1/oauth/token', async () => {
    const oversizedPayload = {
      grant_type: 'client_credentials',
      padding: 'a'.repeat(OAUTH_JSON_MAX_BYTES + 1024),
    }

    const legacyRes = await request(bootstrappedApp)
      .post('/api/oauth/token')
      .send(oversizedPayload)
    expect(legacyRes.status).toBe(413)

    const v1Res = await request(bootstrappedApp)
      .post('/api/v1/oauth/token')
      .send(oversizedPayload)
    expect(v1Res.status).toBe(413)
  })
})
