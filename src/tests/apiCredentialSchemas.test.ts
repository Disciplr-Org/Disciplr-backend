import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'
import { ApiScope } from '../types/auth.js'
import {
  apiKeyIdParamSchema,
  createApiKeySchema,
  oauthTokenRequestSchema,
} from '../lib/apiCredentialSchemas.js'

const NOW = new Date('2026-06-01T12:00:00.000Z')
const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000
const UUID = '550e8400-e29b-41d4-a716-446655440000'
const ALL_SCOPES = Object.values(ApiScope)

const validApiKey = () => ({
  label: 'CI key',
  scopes: [ApiScope.ReadVaults],
})

const validOAuthRequest = () => ({
  grant_type: 'client_credentials',
  client_id: UUID,
  client_secret: 'client-secret',
})

type SchemaCase = [name: string, input: unknown, expectedSuccess: boolean, expectedPath?: Array<string | number>]

describe('apiCredentialSchemas', () => {
  beforeEach(() => {
    jest.useFakeTimers()
    jest.setSystemTime(NOW)
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  describe('createApiKeySchema', () => {
    const cases: SchemaCase[] = [
      ['accepts a label of 100 characters', { ...validApiKey(), label: 'a'.repeat(100) }, true, undefined],
      ['rejects a label of 101 characters', { ...validApiKey(), label: 'a'.repeat(101) }, false, ['label']],
      ['rejects a whitespace-only label', { ...validApiKey(), label: '   \t\n' }, false, ['label']],
      ['accepts one valid scope', validApiKey(), true, undefined],
      [
        'rejects duplicate scopes',
        { ...validApiKey(), scopes: [ApiScope.ReadVaults, ApiScope.ReadVaults] },
        false,
        ['scopes'],
      ],
      [
        'rejects 21 scopes',
        {
          ...validApiKey(),
          scopes: Array.from({ length: 21 }, (_, index) => ALL_SCOPES[index % ALL_SCOPES.length]),
        },
        false,
        ['scopes'],
      ],
      [
        'rejects an unknown scope string',
        { ...validApiKey(), scopes: ['read:not-a-scope'] },
        false,
        ['scopes', 0],
      ],
      [
        'accepts expiresAt exactly one year ahead',
        { ...validApiKey(), expiresAt: new Date(NOW.getTime() + ONE_YEAR_MS).toISOString() },
        true,
        undefined,
      ],
      [
        'accepts expiresAt just under one year ahead',
        { ...validApiKey(), expiresAt: new Date(NOW.getTime() + ONE_YEAR_MS - 1000).toISOString() },
        true,
        undefined,
      ],
      [
        'rejects expiresAt 1 second in the past',
        { ...validApiKey(), expiresAt: new Date(NOW.getTime() - 1000).toISOString() },
        false,
        ['expiresAt'],
      ],
      [
        'rejects expiresAt 365 days and 1 minute ahead',
        { ...validApiKey(), expiresAt: new Date(NOW.getTime() + ONE_YEAR_MS + 60_000).toISOString() },
        false,
        ['expiresAt'],
      ],
    ]

    it.each(cases)('%s', (_name, input, expectedSuccess, expectedPath) => {
      const result = createApiKeySchema.safeParse(input)

      expect(result.success).toBe(expectedSuccess)
      if (!result.success) {
        expect(result.error.issues[0]?.path).toEqual(expectedPath)
      }
    })
  })

  describe('oauthTokenRequestSchema', () => {
    const cases: SchemaCase[] = [
      ['accepts a valid client_credentials request', validOAuthRequest(), true, undefined],
      ['accepts a client_secret of 512 characters', { ...validOAuthRequest(), client_secret: 's'.repeat(512) }, true, undefined],
      ['accepts a scope of 256 characters', { ...validOAuthRequest(), scope: 's'.repeat(256) }, true, undefined],
      [
        'rejects grant_type password',
        { ...validOAuthRequest(), grant_type: 'password' },
        false,
        ['grant_type'],
      ],
      ['rejects a non-UUID client_id', { ...validOAuthRequest(), client_id: 'not-a-uuid' }, false, ['client_id']],
      [
        'rejects a client_secret of 513 characters',
        { ...validOAuthRequest(), client_secret: 's'.repeat(513) },
        false,
        ['client_secret'],
      ],
      ['rejects a scope of 257 characters', { ...validOAuthRequest(), scope: 's'.repeat(257) }, false, ['scope']],
    ]

    it.each(cases)('%s', (_name, input, expectedSuccess, expectedPath) => {
      const result = oauthTokenRequestSchema.safeParse(input)

      expect(result.success).toBe(expectedSuccess)
      if (!result.success) {
        expect(result.error.issues[0]?.path).toEqual(expectedPath)
      }
    })
  })

  describe('apiKeyIdParamSchema', () => {
    it('accepts a UUID id', () => {
      expect(apiKeyIdParamSchema.safeParse({ id: UUID }).success).toBe(true)
    })

    it('rejects a non-UUID id', () => {
      const result = apiKeyIdParamSchema.safeParse({ id: 'not-a-uuid' })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues[0]?.path).toEqual(['id'])
      }
    })
  })
})
