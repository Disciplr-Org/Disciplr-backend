import test from 'node:test'
import assert from 'node:assert/strict'
import { Validator } from '@seriousme/openapi-schema-validator'
import { createApp } from '../../api/index.mjs'
import { MemoryStore } from '../store.mjs'
import { OPENAPI } from '../openapi.mjs'

function listRoutes(app) {
  const routes = []

  function walk(stack, prefix = '') {
    for (const layer of stack) {
      if (layer.route) {
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path]
        for (const path of paths) {
          const normalizedPath = `${prefix}${path}`.replace(/:([^/]+)/g, '{$1}')
          for (const [method, enabled] of Object.entries(layer.route.methods)) {
            if (enabled) routes.push([method.toUpperCase(), normalizedPath])
          }
        }
      } else if (layer.handle?.stack) {
        // The deployed router is mounted at /api and /api/v1; the spec uses /api.
        walk(layer.handle.stack, `${prefix}/api`)
      }
    }
  }

  walk(app._router.stack)
  return routes
}

test('apilib/openapi.mjs is a valid OpenAPI 3.0 document', async () => {
  const validator = new Validator()
  const result = await validator.validate(OPENAPI)
  if (!result.valid) {
    console.error('OpenAPI specification validation errors:', result.errors)
  }
  assert.equal(result.valid, true, 'OPENAPI must be valid according to the OpenAPI 3.0 specification')
})

test('Every deployed API route is documented and every documented operation is deployed', () => {
  const store = new MemoryStore()
  const app = createApp(async () => store, { NODE_ENV: 'test', STORE_MODE: 'memory' })
  const deployedRoutes = listRoutes(app)
  const documentedRoutes = Object.entries(OPENAPI.paths).flatMap(([path, pathItem]) =>
    Object.keys(pathItem)
      .filter((method) =>
        ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'].includes(method.toLowerCase()),
      )
      .map((method) => [method.toUpperCase(), `/api${path.replace(/:([^/]+)/g, '{$1}')}`]),
  )
  const key = ([method, path]) => `${method} ${path}`
  const deployed = new Set(deployedRoutes.map(key))
  const documented = new Set(documentedRoutes.map(key))
  const undocumentedRoutes = [...deployed].filter((route) => !documented.has(route)).sort()
  const staleDocumentation = [...documented].filter((route) => !deployed.has(route)).sort()

  assert.equal(
    undocumentedRoutes.length,
    0,
    `Undocumented deployed API routes:\n${undocumentedRoutes.join('\n')}`,
  )
  assert.equal(
    staleDocumentation.length,
    0,
    `Documented API operations without a deployed route:\n${staleDocumentation.join('\n')}`,
  )
})

test('Every path and operation in OPENAPI has unique operationId and component references', () => {
  const seenOperationIds = new Set()

  for (const [pathStr, pathItem] of Object.entries(OPENAPI.paths)) {
    for (const [method, op] of Object.entries(pathItem)) {
      if (['get', 'post', 'put', 'delete', 'patch'].includes(method.toLowerCase())) {
        assert.ok(op.operationId, `Operation ${method.toUpperCase()} ${pathStr} must have an operationId`)
        assert.ok(!seenOperationIds.has(op.operationId), `operationId "${op.operationId}" must be unique`)
        seenOperationIds.add(op.operationId)

        // Verify 2xx response has schema
        const successStatus = Object.keys(op.responses).find((s) => s.startsWith('2'))
        assert.ok(successStatus, `Operation ${op.operationId} must have a 2xx response`)
        const resp2xx = op.responses[successStatus]
        assert.ok(resp2xx.content && resp2xx.content['application/json'], `Operation ${op.operationId} must return application/json`)
        assert.ok(resp2xx.content['application/json'].schema, `Operation ${op.operationId} 2xx response must specify a schema`)
      }
    }
  }
})
