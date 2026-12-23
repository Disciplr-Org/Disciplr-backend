import { describe, expect, it } from '@jest/globals'
import { generateOpenApiSpec } from '../docs/openapi-generator.js'
import { DISPUTE_RESOLUTION_TARGETS } from '../types/vault.js'

const spec = generateOpenApiSpec()
const paths = spec.paths ?? {}

const VAULT_OPERATIONS = [
  ['get', '/api/vaults/{id}'],
  ['patch', '/api/vaults/{id}'],
  ['get', '/api/vaults/{id}/timeline'],
  ['post', '/api/vaults/{id}/cancel'],
  ['post', '/api/vaults/{id}/dispute'],
  ['post', '/api/vaults/{id}/resolve-dispute'],
  ['get', '/api/vaults/user/{address}'],
] as const

describe('OpenAPI per-vault routes (#2014)', () => {
  it.each(VAULT_OPERATIONS)('documents %s %s', (method, path) => {
    const operation = (paths[path] as Record<string, any> | undefined)?.[method]
    expect(operation).toBeDefined()
    expect(operation.tags).toContain('Vaults')
    expect(operation.security).toEqual([{ bearerAuth: [] }])
    expect(operation.responses?.['200']).toBeDefined()
  })

  it('documents ETag, If-None-Match and 304 on GET /api/vaults/{id}', () => {
    const operation = paths['/api/vaults/{id}']?.get as any
    expect(operation.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'id', in: 'path', required: true }),
        expect.objectContaining({ name: 'If-None-Match', in: 'header' }),
      ]),
    )
    expect(operation.responses?.['304']).toBeDefined()
    expect(operation.responses?.['200']?.headers?.ETag).toBeDefined()
  })

  it('documents required X-Vault-Revision and 400/409 on PATCH /api/vaults/{id}', () => {
    const operation = paths['/api/vaults/{id}']?.patch as any
    expect(operation.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'X-Vault-Revision', in: 'header', required: true }),
      ]),
    )
    expect(operation.responses?.['400']).toBeDefined()
    expect(operation.responses?.['409']).toBeDefined()
  })

  it('documents the dispute target enum on resolve-dispute', () => {
    const operation = paths['/api/vaults/{id}/resolve-dispute']?.post as any
    const targetSchema =
      operation.requestBody?.content?.['application/json']?.schema?.properties?.target
    expect(targetSchema?.enum).toEqual([...DISPUTE_RESOLUTION_TARGETS])
  })

  it('documents 400 and 403 on GET /api/vaults/user/{address}', () => {
    const operation = paths['/api/vaults/user/{address}']?.get as any
    expect(operation.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'address', in: 'path', required: true }),
      ]),
    )
    expect(operation.responses?.['400']).toBeDefined()
    expect(operation.responses?.['403']).toBeDefined()
  })
})
