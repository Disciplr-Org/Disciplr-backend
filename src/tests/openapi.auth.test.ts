import { describe, it, expect } from '@jest/globals'
import { generateOpenApiSpec } from '../docs/openapi-generator.js'

type Operation = {
  tags?: string[]
  security?: Array<Record<string, unknown>>
  parameters?: Array<{ name: string; in: string; required?: boolean }>
  requestBody?: { content?: Record<string, { schema?: Record<string, unknown> }> }
  responses?: Record<string, unknown>
}

const spec = generateOpenApiSpec() as unknown as {
  paths: Record<string, Record<string, Operation>>
  components: { schemas: Record<string, unknown> }
}

const expectedOperations = [
  { path: '/api/auth/refresh', method: 'post' },
  { path: '/api/auth/logout', method: 'post' },
  { path: '/api/auth/logout-all', method: 'post' },
  { path: '/api/auth/webauthn/challenge', method: 'post' },
  { path: '/api/auth/webauthn/assert', method: 'post' },
  { path: '/api/auth/users/{id}/role', method: 'post' },
] as const

describe('OpenAPI auth session and step-up routes', () => {
  it.each(expectedOperations)('documents $method $path under the Auth tag', ({ path, method }) => {
    const operation = spec.paths[path]?.[method]
    expect(operation).toBeDefined()
    expect(operation?.tags).toContain('Auth')
  })

  it('documents admin-only role changes with the step-up session header', () => {
    const operation = spec.paths['/api/auth/users/{id}/role']?.post
    expect(operation?.security).toEqual([{ bearerAuth: [] }])
    expect(operation?.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'id', in: 'path', required: true }),
        expect.objectContaining({ name: 'X-Step-Up-Session-Id', in: 'header' }),
      ]),
    )
    expect(operation?.responses?.['200']).toBeDefined()
    expect(operation?.responses?.['401']).toBeDefined()
    expect(operation?.responses?.['403']).toBeDefined()
    expect(operation?.responses?.['404']).toBeDefined()
  })

  it('documents refresh-token reuse/revocation as 401', () => {
    const operation = spec.paths['/api/auth/refresh']?.post
    expect(operation?.responses?.['401']).toBeDefined()
    expect(operation?.responses?.['400']).toBeDefined()
  })

  it('reuses the router zod schemas for request bodies', () => {
    const roleSchema = spec.paths['/api/auth/users/{id}/role']?.post?.requestBody?.content?.['application/json']?.schema
    expect(roleSchema).toMatchObject({ properties: { role: { enum: ['USER', 'VERIFIER', 'ADMIN'] } } })

    const refreshSchema = spec.paths['/api/auth/refresh']?.post?.requestBody?.content?.['application/json']?.schema
    expect(refreshSchema).toMatchObject({ required: ['refreshToken'] })

    const logoutSchema = spec.paths['/api/auth/logout']?.post?.requestBody?.content?.['application/json']?.schema
    expect((logoutSchema?.properties as Record<string, unknown> | undefined)?.refreshToken).toBeDefined()

    const assertSchema = spec.paths['/api/auth/webauthn/assert']?.post?.requestBody?.content?.['application/json']?.schema
    const properties = assertSchema?.properties as Record<string, Record<string, unknown>>
    expect(properties.nonce).toMatchObject({ format: 'uuid' })
    expect(properties.credentialId).toMatchObject({ minLength: 16, maxLength: 1024 })
    expect(properties.credentialId.pattern).toBe('^[A-Za-z0-9_-]+$')
    expect(properties.publicKey).toMatchObject({ minLength: 1, maxLength: 8192 })
  })
})
