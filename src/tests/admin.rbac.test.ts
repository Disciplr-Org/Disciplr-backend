import express, { type Express, type Router } from 'express'
import request from 'supertest'
import { jest, describe, it, expect, beforeEach, afterAll } from '@jest/globals'

const TEST_JWT_SECRET = 'admin-rbac-matrix-test-secret-0123456789abcdef'
process.env.JWT_SECRET = TEST_JWT_SECRET
process.env.JWT_ACCESS_SECRET = TEST_JWT_SECRET
process.env.SECURITY_RATE_LIMIT_MAX_REQUESTS = '10000'
delete process.env.REDIS_URL

const dbTouchState = { count: 0, labels: [] as string[] }

const touchDatabase = (label: string): never => {
  dbTouchState.count += 1
  dbTouchState.labels.push(label)
  throw new Error(`Unexpected ${label} access before authorization`)
}

const createThrowingProxy = (label: string): any => {
  const fn: any = function () {
    return touchDatabase(label)
  }

  const proxy: any = new Proxy(fn, {
    apply() {
      return touchDatabase(label)
    },
    construct() {
      return touchDatabase(label)
    },
    get(_target, prop) {
      if (prop === 'then') return undefined
      if (prop === 'default') return proxy
      if (prop === '__esModule') return true
      if (prop === Symbol.toStringTag) return label
      return touchDatabase(label)
    },
  })

  return proxy
}

const throwingDb = createThrowingProxy('db')
const throwingPool = createThrowingProxy('db pool')
const throwingPrisma = createThrowingProxy('Prisma')

jest.unstable_mockModule('../db/knex.js', () => ({
  db: throwingDb,
  closeDatabase: async () => undefined,
}))

jest.unstable_mockModule('../db/index.js', () => ({
  __esModule: true,
  db: throwingDb,
  default: throwingDb,
  pool: throwingPool,
}))

jest.unstable_mockModule('../lib/prisma.js', () => ({
  __esModule: true,
  prisma: throwingPrisma,
}))

const { TEST_TOKENS } = await import('./helpers/rbacTestUtils.js')
const { bootstrapApp } = await import('../app-bootstrap.js')
const { adminRouter } = await import('../routes/admin.js')
const { adminVerifiersRouter } = await import('../routes/adminVerifiers.js')
const { adminWebhooksRouter, adminVaultReplayRouter } = await import('../routes/adminWebhooks.js')
const { authenticate } = await import('../middleware/auth.js')
const { requireAdmin } = await import('../middleware/rbac.js')

const { app: realApp } = bootstrapApp()

const DUMMY_UUID = '11111111-1111-4111-8111-111111111111'

const joinPaths = (base: string, routePath: string): string => {
  const normalizedBase = base.replace(/\/+$/, '')
  if (!routePath || routePath === '/') return normalizedBase || '/'
  const normalizedRoute = routePath.replace(/^\/+/, '')
  return `${normalizedBase}/${normalizedRoute}`
}

const fillPathParams = (path: string): string =>
  path.replace(/:[A-Za-z0-9_]+/g, DUMMY_UUID)

type RouterSpec = {
  name: string
  router: Router
  legacyBase: string
  versionedBase: string
}

const routerSpecs: RouterSpec[] = [
  {
    name: 'adminRouter',
    router: adminRouter,
    legacyBase: '/api/admin',
    versionedBase: '/api/v1/admin',
  },
  {
    name: 'adminVerifiersRouter',
    router: adminVerifiersRouter,
    legacyBase: '/api/admin/verifiers',
    versionedBase: '/api/v1/admin/verifiers',
  },
  {
    name: 'adminWebhooksRouter',
    router: adminWebhooksRouter,
    legacyBase: '/api/admin/webhooks',
    versionedBase: '/api/v1/admin/webhooks',
  },
  {
    name: 'adminVaultReplayRouter',
    router: adminVaultReplayRouter,
    legacyBase: '/api/admin/vaults',
    versionedBase: '/api/v1/admin/vaults',
  },
]

type DiscoveredRoute = {
  method: string
  path: string
}

const collectRoutes = (router: Router, prefix = ''): DiscoveredRoute[] => {
  const routes: DiscoveredRoute[] = []
  const stack = ((router as any).stack ?? []) as any[]

  for (const layer of stack) {
    if (layer.route) {
      const routePaths = Array.isArray(layer.route.path)
        ? layer.route.path
        : [layer.route.path]
      const methods = Object.keys(layer.route.methods ?? {}).filter(
        (method) => layer.route.methods[method] && method !== '_all',
      )

      for (const routePath of routePaths) {
        const fullPath = joinPaths(prefix, routePath)
        for (const method of methods) {
          routes.push({ method: method.toUpperCase(), path: fullPath })
        }
      }
    } else if (
      layer.handle &&
      typeof layer.handle === 'function' &&
      Array.isArray(layer.handle.stack)
    ) {
      const nestedPrefix = typeof layer.path === 'string'
        ? joinPaths(prefix, layer.path)
        : prefix
      routes.push(...collectRoutes(layer.handle, nestedPrefix))
    }
  }

  return routes
}

type RouteEntry = {
  routerName: string
  method: string
  legacyDisplayPath: string
  versionedDisplayPath: string
  legacyRequestPath: string
  versionedRequestPath: string
}

const routeEntries: RouteEntry[] = routerSpecs.flatMap((spec) =>
  collectRoutes(spec.router).map((route) => {
    const legacyDisplayPath = joinPaths(spec.legacyBase, route.path)
    const versionedDisplayPath = joinPaths(spec.versionedBase, route.path)
    return {
      routerName: spec.name,
      method: route.method,
      legacyDisplayPath,
      versionedDisplayPath,
      legacyRequestPath: fillPathParams(legacyDisplayPath),
      versionedRequestPath: fillPathParams(versionedDisplayPath),
    }
  }),
)

const guardViolations = routerSpecs.flatMap((spec) => {
  const stack = ((spec.router as any).stack ?? []) as any[]
  const firstRouteIndex = stack.findIndex((layer) => layer.route)
  const guardLayers = firstRouteIndex === -1 ? stack : stack.slice(0, firstRouteIndex)
  const matches = (layer: any, handler: unknown, name: string): boolean =>
    layer.handle === handler || layer.name === name || layer.handle?.name === name

  const missing: string[] = []
  if (!guardLayers.some((layer) => matches(layer, authenticate, 'authenticate'))) {
    missing.push('authenticate')
  }
  if (!guardLayers.some((layer) => matches(layer, requireAdmin, 'requireAdmin'))) {
    missing.push('requireAdmin')
  }

  return missing.length > 0 ? [{ router: spec.name, missing }] : []
})

const wrapHandle = (layer: any): void => {
  if (layer.__adminRbacWrapped) return
  const original = layer.handle
  if (typeof original !== 'function') return

  const wrapped = function (this: unknown, req: any, res: any, next: any) {
    try {
      const result = original.call(this, req, res, next)
      if (result && typeof result.then === 'function') {
        result.catch(next)
      }
      return result
    } catch (error) {
      next(error)
      return undefined
    }
  }

  try {
    Object.defineProperty(wrapped, 'name', {
      value: original.name || 'wrappedAdminHandler',
    })
  } catch {}

  layer.handle = wrapped
  layer.__adminRbacWrapped = true
}

const wrapRouterAsyncHandlers = (router: Router): void => {
  const stack = ((router as any).stack ?? []) as any[]
  for (const layer of stack) {
    if (layer.route) {
      for (const routeLayer of layer.route.stack ?? []) {
        wrapHandle(routeLayer)
      }
    } else if (
      layer.handle &&
      typeof layer.handle === 'function' &&
      Array.isArray(layer.handle.stack)
    ) {
      wrapRouterAsyncHandlers(layer.handle)
    } else {
      wrapHandle(layer)
    }
  }
}

for (const spec of routerSpecs) {
  wrapRouterAsyncHandlers(spec.router)
}

const buildIsolatedApp = (spec: RouterSpec): Express => {
  const isolated = express()
  isolated.use(express.json())
  isolated.use(spec.legacyBase, spec.router)
  isolated.use((err: any, _req: any, res: any, _next: any) => {
    if (!res.headersSent) {
      res.status(500).json({ error: 'internal test error', detail: String(err) })
    }
  })
  return isolated
}

const isolatedApps = new Map<string, Express>(
  routerSpecs.map((spec) => [spec.name, buildIsolatedApp(spec)]),
)

const testTokens = {
  USER: TEST_TOKENS.user('admin-rbac-matrix-user'),
  VERIFIER: TEST_TOKENS.verifier('admin-rbac-matrix-verifier'),
  ADMIN: TEST_TOKENS.admin('admin-rbac-matrix-admin'),
}

const adminRouteHeaders = {
  'x-step-up-session-id': 'admin-rbac-matrix-step-up',
  'x-confirmation-token': 'admin-rbac-matrix-confirmation',
}

type RoleCase = {
  roleLabel: string
  token: string | null
  expectedStatus?: 401 | 403
  extraHeaders?: Record<string, string>
}

const roleCases: RoleCase[] = [
  { roleLabel: 'anonymous', token: null, expectedStatus: 401 },
  { roleLabel: 'USER', token: testTokens.USER, expectedStatus: 403 },
  { roleLabel: 'VERIFIER', token: testTokens.VERIFIER, expectedStatus: 403 },
  {
    roleLabel: 'ADMIN',
    token: testTokens.ADMIN,
    extraHeaders: adminRouteHeaders,
  },
]

type MatrixCase = {
  routerName: string
  roleLabel: string
  method: string
  displayPath: string
  requestPath: string
  prefixLabel: string
  token: string | null
  expectedStatus?: 401 | 403
  extraHeaders?: Record<string, string>
}

const fullAppCases: MatrixCase[] = routeEntries.flatMap((route) =>
  (['legacy', 'versioned'] as const).flatMap((prefix) => {
    const displayPath = prefix === 'legacy'
      ? route.legacyDisplayPath
      : route.versionedDisplayPath
    const requestPath = prefix === 'legacy'
      ? route.legacyRequestPath
      : route.versionedRequestPath

    return roleCases.map((role) => ({
      routerName: route.routerName,
      roleLabel: role.roleLabel,
      method: route.method,
      displayPath,
      requestPath,
      prefixLabel: prefix,
      token: role.token,
      expectedStatus: role.expectedStatus,
      extraHeaders: role.extraHeaders,
    }))
  }),
)

const isolatedCases: MatrixCase[] = routeEntries.flatMap((route) =>
  roleCases
    .filter((role) => role.expectedStatus !== undefined)
    .map((role) => ({
      routerName: route.routerName,
      roleLabel: role.roleLabel,
      method: route.method,
      displayPath: route.legacyDisplayPath,
      requestPath: route.legacyRequestPath,
      prefixLabel: 'isolated',
      token: role.token,
      expectedStatus: role.expectedStatus,
      extraHeaders: role.extraHeaders,
    })),
)

type MatrixResponse = {
  status: number
}

const sendMatrixRequest = async (
  app: Express,
  testCase: MatrixCase,
): Promise<MatrixResponse> => {
  let req = (request(app) as any)[testCase.method.toLowerCase()](testCase.requestPath)
  req = req.set('Accept', 'application/json')

  if (testCase.token) {
    req = req.set('Authorization', `Bearer ${testCase.token}`)
  }
  if (testCase.extraHeaders) {
    for (const [header, value] of Object.entries(testCase.extraHeaders)) {
      req = req.set(header, value)
    }
  }
  if (testCase.method !== 'GET' && testCase.method !== 'HEAD') {
    req = req.send({})
  }

  return req
}

const offendingRoute = (testCase: MatrixCase, response: MatrixResponse): string =>
  `${testCase.roleLabel} ${testCase.method} ${testCase.displayPath} (${testCase.prefixLabel}) returned ${response.status}`

const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined)

afterAll(() => {
  consoleWarnSpy.mockRestore()
  consoleErrorSpy.mockRestore()
})

beforeEach(() => {
  dbTouchState.count = 0
  dbTouchState.labels.length = 0
})

describe('admin RBAC matrix route discovery', () => {
  it('discovers routes from every admin router stack', () => {
    const counts = routerSpecs.map((spec) => ({
      router: spec.name,
      routes: routeEntries.filter((route) => route.routerName === spec.name).length,
    }))
    const emptyRouters = counts.filter((entry) => entry.routes === 0)

    expect(counts.length).toBe(routerSpecs.length)
    expect(
      emptyRouters,
      `Offending admin router(s) with no discovered routes: ${JSON.stringify(emptyRouters)}`,
    ).toEqual([])
    expect(routeEntries.length).toBeGreaterThan(0)
  })

  it('declares explicit authenticate and requireAdmin guards on every admin router', () => {
    expect(
      guardViolations,
      `Offending admin router(s) missing explicit guards: ${JSON.stringify(guardViolations)}`,
    ).toEqual([])
  })
})

describe('admin RBAC matrix on the bootstrapped app', () => {
  for (const testCase of fullAppCases) {
    it(`${testCase.roleLabel} ${testCase.method} ${testCase.displayPath} (${testCase.prefixLabel})`, async () => {
      const response = await sendMatrixRequest(realApp, testCase)

      if (testCase.expectedStatus !== undefined) {
        expect(
          response.status,
          `Offending admin route(s): ${offendingRoute(testCase, response)}, expected ${testCase.expectedStatus}`,
        ).toBe(testCase.expectedStatus)
        expect(
          dbTouchState.count,
          `Offending admin route(s): ${testCase.roleLabel} ${testCase.method} ${testCase.displayPath} (${testCase.prefixLabel}) touched ${JSON.stringify(dbTouchState.labels)} before authorization`,
        ).toBe(0)
      } else {
        expect(
          response.status === 401 || response.status === 403,
          `Offending admin route(s): ${offendingRoute(testCase, response)}; ADMIN must not be rejected by authentication/authorization`,
        ).toBe(false)
      }
    })
  }
})

describe('admin router guards in isolation from parent admin mounts', () => {
  for (const testCase of isolatedCases) {
    it(`${testCase.routerName} ${testCase.roleLabel} ${testCase.method} ${testCase.displayPath}`, async () => {
      const isolatedApp = isolatedApps.get(testCase.routerName)!
      const response = await sendMatrixRequest(isolatedApp, testCase)

      expect(
        response.status,
        `Offending admin route(s): ${offendingRoute(testCase, response)}, expected ${testCase.expectedStatus}`,
      ).toBe(testCase.expectedStatus)
      expect(
        dbTouchState.count,
        `Offending admin route(s): ${testCase.routerName} ${testCase.roleLabel} ${testCase.method} ${testCase.displayPath} touched ${JSON.stringify(dbTouchState.labels)} before authorization`,
      ).toBe(0)
    })
  }
})
