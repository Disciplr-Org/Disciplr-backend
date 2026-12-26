import { describe, it, expect } from '@jest/globals'
import { generateOpenApiSpec } from '../docs/openapi-generator.js'

type Operation = {
  operationId?: string
  tags?: string[]
  security?: Array<Record<string, unknown>>
  parameters?: Array<{ name: string; in: string; required?: boolean }>
  responses?: Record<string, unknown>
  requestBody?: unknown
}

const spec = generateOpenApiSpec() as {
  paths: Record<string, Record<string, Operation>>
  components: { schemas: Record<string, unknown> }
}

const expectedOperations: Array<{
  path: string
  method: string
  operationId: string
  tag: string
}> = [
  {
    path: '/api/admin/confirm/prepare',
    method: 'post',
    operationId: 'adminPrepareConfirmationToken',
    tag: 'Admin Security',
  },
  {
    path: '/api/admin/confirm/approve/{tokenId}',
    method: 'post',
    operationId: 'adminApproveConfirmationToken',
    tag: 'Admin Security',
  },
  {
    path: '/api/admin/impersonate/{userId}',
    method: 'post',
    operationId: 'adminImpersonateUser',
    tag: 'Admin Security',
  },
  {
    path: '/api/admin/audit-logs/organizations/{organizationId}/export',
    method: 'get',
    operationId: 'adminExportOrganizationAuditLogs',
    tag: 'Audit Logs',
  },
  {
    path: '/api/admin/audit-logs/organizations/{organizationId}/verify',
    method: 'get',
    operationId: 'adminVerifyOrganizationAuditLogChain',
    tag: 'Audit Logs',
  },
  {
    path: '/api/admin/audit-logs/verify',
    method: 'post',
    operationId: 'adminVerifyAuditLogChain',
    tag: 'Audit Logs',
  },
]

describe('OpenAPI admin security and audit-log paths', () => {
  it.each(expectedOperations)('documents $method $path', ({ path, method, operationId, tag }) => {
    const operation = spec.paths[path]?.[method]

    expect(operation).toBeDefined()
    expect(operation.operationId).toBe(operationId)
    expect(operation.tags).toContain(tag)
    expect(operation.security).toEqual([{ bearerAuth: [] }])
    expect(operation.responses?.['401']).toBeDefined()
    expect(operation.responses?.['403']).toBeDefined()
  })

  it('declares the step-up header on impersonate', () => {
    const operation = spec.paths['/api/admin/impersonate/{userId}']?.post
    const params = operation?.parameters ?? []

    expect(
      params.find(
        (param) => param.in === 'header' && param.name.toLowerCase() === 'x-step-up-session-id',
      ),
    ).toBeDefined()
  })

  it('documents dual-control prepare and approve request/response contracts', () => {
    const prepare = spec.paths['/api/admin/confirm/prepare']?.post
    const approve = spec.paths['/api/admin/confirm/approve/{tokenId}']?.post

    expect(prepare?.responses?.['201']).toBeDefined()
    expect(prepare?.responses?.['400']).toBeDefined()
    expect(approve?.responses?.['404']).toBeDefined()
    expect(approve?.responses?.['409']).toBeDefined()
    expect(
      (approve?.parameters ?? []).find((param) => param.name === 'tokenId' && param.in === 'path')?.required,
    ).toBe(true)
  })

  it('documents audit-log export content type and verification result schema', () => {
    const exportOp = spec.paths['/api/admin/audit-logs/organizations/{organizationId}/export']?.get
    const verifyOrg = spec.paths['/api/admin/audit-logs/organizations/{organizationId}/verify']?.get
    const verify = spec.paths['/api/admin/audit-logs/verify']?.post

    expect(exportOp?.responses?.['200']).toMatchObject({
      content: { 'application/json': expect.any(Object) },
    })
    expect(verifyOrg?.responses?.['200']).toBeDefined()
    expect(verifyOrg?.responses?.['409']).toBeDefined()
    expect(verify?.responses?.['200']).toBeDefined()
    expect(verify?.responses?.['409']).toBeDefined()
  })

  it('registers the admin security and audit-log components', () => {
    expect(Object.keys(spec.components.schemas)).toEqual(
      expect.arrayContaining([
        'PrepareConfirmationRequest',
        'PrepareConfirmationResponse',
        'ApproveConfirmationResponse',
        'ImpersonationResponse',
        'AuditLogEntry',
        'AuditLogIntegrityFailure',
        'AuditLogVerificationResult',
        'AuditLogExport',
      ]),
    )
  })
})
