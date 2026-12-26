import { describe, it, expect } from '@jest/globals'
import {
  generateOpenApiSpec,
  PrivacyAccountDeletionResponseSchema,
  PrivacyExportResponseSchema,
} from '../docs/openapi-generator.js'

type JsonContent = { 'application/json': { schema: { $ref?: string } } }

type Operation = {
  tags?: string[]
  security?: Array<Record<string, unknown>>
  parameters?: Array<{ name: string; in: string; required?: boolean }>
  responses: Record<string, { description: string; content?: JsonContent }>
}

const spec = generateOpenApiSpec() as unknown as {
  paths: Record<string, Record<string, Operation>>
}

const operations = [
  { path: '/api/privacy/export', method: 'get', schema: 'PrivacyExportResponse' },
  { path: '/api/privacy/account', method: 'delete', schema: 'PrivacyAccountDeletionResponse' },
]

describe('OpenAPI privacy paths', () => {
  describe.each(operations)('$method $path', ({ path, method, schema }) => {
    const operation = spec.paths[path]?.[method]

    it('is registered with the Privacy tag and bearer security', () => {
      expect(operation).toBeDefined()
      expect(operation.tags).toEqual(['Privacy'])
      expect(operation.security).toEqual([{ bearerAuth: [] }])
    })

    it('requires the creator query parameter', () => {
      expect(operation.parameters).toEqual([
        expect.objectContaining({ name: 'creator', in: 'query', required: true }),
      ])
    })

    it('documents the success body and the shared error envelope', () => {
      const ref = (status: string) =>
        operation.responses[status].content?.['application/json'].schema.$ref

      expect(ref('200')).toBe(`#/components/schemas/${schema}`)
      expect(ref('400')).toBe('#/components/schemas/ErrorEnvelope')
      expect(ref('404')).toBe('#/components/schemas/ErrorEnvelope')
    })

    it('notes that non-owners get the same 404 as non-existent data', () => {
      expect(operation.responses['404'].description).toMatch(/non-owners.*same response/i)
    })
  })

  it('describes the bodies returned by the routes', () => {
    expect(PrivacyExportResponseSchema.safeParse({
      creator: 'user_123',
      exportDate: '2026-06-02T10:00:00.000Z',
      truncated: false,
      data: {
        vaults: [],
        notifications: [],
        notificationPreferences: { user: {}, organizations: [] },
        memberships: [],
        invitations: [],
        apiKeys: [],
        sessions: [],
        auditEvents: [],
        truncated: false,
        truncatedSections: [],
      },
    }).success).toBe(true)

    expect(PrivacyAccountDeletionResponseSchema.safeParse({
      message: 'Account data has been deleted.',
      deletedCount: 2,
      status: 'success',
    }).success).toBe(true)
  })
})
