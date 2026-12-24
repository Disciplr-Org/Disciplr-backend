import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, jest } from '@jest/globals'
import crypto, { type KeyObject } from 'node:crypto'

/**
 * WebAuthn assertion verification tests.
 *
 * These tests exercise the public AuthService API for step-up:
 *   - a challenge nonce is never a valid step-up session
 *   - an assertion with an invalid signature is rejected
 *   - an assertion for the wrong challenge is rejected
 *   - an assertion for the wrong origin is rejected
 *   - a counter regression is rejected
 *   - a valid assertion issues a single-use session bound to user and action
 *   - unregistered credentials are rejected
 *
 * Fixtures are produced with a software authenticator built on P-256 keys
 * from node:crypto.
 */

const ORIGIN = 'http://localhost:3000'
const RP_ID = 'localhost'

// In-memory credential store keyed by credential_id.
const credentialStore = new Map<string, { userId: string; publicKey: string; counter: number }>()

const mockPrisma = {
  $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join('?')
    if (sql.includes('SELECT "counter"') && !sql.includes('"public_key"')) {
      const credentialId = values[0] as string
      const existing = credentialStore.get(credentialId)
      return existing ? [{ counter: existing.counter }] : []
    }
    if (sql.includes('FROM "webauthn_credentials"') && sql.includes('"public_key"')) {
      const credentialId = values[0] as string
      const existing = credentialStore.get(credentialId)
      return existing
        ? [{
            user_id: existing.userId,
            credential_id: credentialId,
            public_key: existing.publicKey,
            counter: existing.counter,
          }]
        : []
    }
    return []
  }),
  $executeRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join('?')
    if (sql.includes('INSERT INTO "webauthn_credentials"')) {
      const [userId, credentialId, publicKey] = values as [string, string, string]
      if (credentialStore.has(credentialId)) return 0
      credentialStore.set(credentialId, { userId, publicKey, counter: 0 })
      return 1
    }
    if (sql.includes('UPDATE "webauthn_credentials"')) {
      const [newCounter, credentialId] = values as [number, string]
      const existing = credentialStore.get(credentialId)
      if (existing) existing.counter = newCounter
      return 1
    }
    return 1
  }),
}

jest.unstable_mockModule('../lib/prismaScope.js', () => ({
  getPrisma: () => mockPrisma,
  prismaStorage: { getStore: () => undefined },
}))

const { AuthService } = await import('../services/auth.service.js')
const { InMemoryStepUpStore, setStepUpStore } = await import('../services/stepUpStore.js')

// ── Minimal CBOR encoder for fixtures ────────────────────────────────────────

function encodeHead(major: number, length: number): Buffer {
  if (length < 24) return Buffer.from([(major << 5) | length])
  if (length < 256) return Buffer.from([(major << 5) | 24, length])
  const out = Buffer.alloc(3)
  out[0] = (major << 5) | 25
  out.writeUInt16BE(length, 1)
  return out
}

function encodeCbor(value: unknown): Buffer {
  if (typeof value === 'number') {
    if (value >= 0) return Buffer.concat([encodeHead(0, value)])
    return Buffer.concat([encodeHead(1, -1 - value)])
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8')
    return Buffer.concat([encodeHead(3, bytes.length), bytes])
  }
  if (Buffer.isBuffer(value)) {
    return Buffer.concat([encodeHead(2, value.length), value])
  }
  if (value instanceof Map) {
    const parts: Buffer[] = [encodeHead(5, value.size)]
    for (const [key, entry] of value.entries()) {
      parts.push(encodeCbor(key), encodeCbor(entry))
    }
    return Buffer.concat(parts)
  }
  throw new Error('Unsupported CBOR fixture value')
}

// ── Software authenticator fixtures ──────────────────────────────────────────

function buildCoseEs256(x: Buffer, y: Buffer): Buffer {
  return encodeCbor(
    new Map<unknown, unknown>([
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, x],
      [-3, y],
    ]),
  )
}

function generateKeyPair(): { cose: Buffer; privateKey: KeyObject } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string }
  const cose = buildCoseEs256(
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url'),
  )
  return { cose, privateKey }
}

async function registerCredential(userId: string, credentialId: string, counter = 0) {
  const { cose, privateKey } = generateKeyPair()
  await AuthService.registerWebAuthnCredential(userId, credentialId, cose.toString('base64url'))
  if (counter > 0) {
    credentialStore.get(credentialId)!.counter = counter
  }
  return { privateKey, cose }
}

function buildAuthenticatorData(counter: number, opts: { flags?: number; rpId?: string } = {}): Buffer {
  const buf = Buffer.alloc(37)
  crypto.createHash('sha256').update(opts.rpId ?? RP_ID).digest().copy(buf, 0)
  buf[32] = opts.flags ?? 0x01 // UP
  buf.writeUInt32BE(counter, 33)
  return buf
}

function buildAssertion(opts: {
  nonce: string
  credentialId: string
  privateKey: KeyObject
  counter: number
  challenge?: string
  origin?: string
  type?: string
  rpId?: string
  flags?: number
}) {
  const clientData = Buffer.from(
    JSON.stringify({
      type: opts.type ?? 'webauthn.get',
      challenge: opts.challenge ?? opts.nonce,
      origin: opts.origin ?? ORIGIN,
      crossOrigin: false,
    }),
  )
  const authData = buildAuthenticatorData(opts.counter, {
    ...(opts.rpId ? { rpId: opts.rpId } : {}),
    ...(opts.flags !== undefined ? { flags: opts.flags } : {}),
  })
  const clientDataHash = crypto.createHash('sha256').update(clientData).digest()
  const signature = crypto.sign(
    'sha256',
    Buffer.concat([authData, clientDataHash]),
    opts.privateKey,
  )

  return {
    credentialId: opts.credentialId,
    clientDataJSON: clientData.toString('base64url'),
    authenticatorData: authData.toString('base64url'),
    signature: signature.toString('base64url'),
  }
}

const originalEnv = {
  origins: process.env.WEBAUTHN_ORIGINS,
  rpId: process.env.WEBAUTHN_RP_ID,
  requireUp: process.env.WEBAUTHN_REQUIRE_UP,
  requireUv: process.env.WEBAUTHN_REQUIRE_UV,
}

beforeAll(() => {
  process.env.WEBAUTHN_ORIGINS = ORIGIN
  process.env.WEBAUTHN_RP_ID = RP_ID
  process.env.WEBAUTHN_REQUIRE_UP = 'true'
  process.env.WEBAUTHN_REQUIRE_UV = 'false'
})

afterAll(() => {
  for (const [key, value] of [
    ['WEBAUTHN_ORIGINS', originalEnv.origins],
    ['WEBAUTHN_RP_ID', originalEnv.rpId],
    ['WEBAUTHN_REQUIRE_UP', originalEnv.requireUp],
    ['WEBAUTHN_REQUIRE_UV', originalEnv.requireUv],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('WebAuthn step-up assertion verification', () => {
  const CREDENTIAL_ID = 'credential-id-1234567890'

  beforeEach(() => {
    setStepUpStore(new InMemoryStepUpStore())
    credentialStore.clear()
    jest.clearAllMocks()
    jest.useFakeTimers()
    jest.setSystemTime(new Date('2026-06-26T00:00:00.000Z'))
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('rejects a raw challenge nonce used as a step-up session id', async () => {
    const challenge = await AuthService.issueStepUpChallenge('user-1')
    const session = await AuthService.validateStepUpSession(challenge.nonce, 300)
    expect(session).toBeNull()
  })

  it('rejects an assertion with an invalid signature', async () => {
    const { privateKey } = await registerCredential('user-1', CREDENTIAL_ID)
    const challenge = await AuthService.issueStepUpChallenge('user-1')
    const assertion = buildAssertion({
      nonce: challenge.nonce,
      credentialId: CREDENTIAL_ID,
      privateKey,
      counter: 1,
    })

    const tampered = Buffer.from(assertion.signature, 'base64url')
    tampered[tampered.length - 1] ^= 0xff

    const result = await AuthService.verifyStepUpAssertion({
      nonce: challenge.nonce,
      userId: 'user-1',
      credentialId: CREDENTIAL_ID,
      clientDataJSON: assertion.clientDataJSON,
      authenticatorData: assertion.authenticatorData,
      signature: tampered.toString('base64url'),
    })
    expect(result.stepUpSessionId).toBeNull()
  })

  it('rejects an assertion for the wrong challenge', async () => {
    const { privateKey } = await registerCredential('user-1', CREDENTIAL_ID)
    const challenge = await AuthService.issueStepUpChallenge('user-1')
    const assertion = buildAssertion({
      nonce: challenge.nonce,
      credentialId: CREDENTIAL_ID,
      privateKey,
      counter: 1,
      challenge: 'c0a6e0e8-4f5e-4a9c-9f4e-999999999999',
    })
    const result = await AuthService.verifyStepUpAssertion({
      nonce: challenge.nonce,
      userId: 'user-1',
      ...assertion,
    })
    expect(result.stepUpSessionId).toBeNull()
  })

  it('rejects an assertion for the wrong origin', async () => {
    const { privateKey } = await registerCredential('user-1', CREDENTIAL_ID)
    const challenge = await AuthService.issueStepUpChallenge('user-1')
    const assertion = buildAssertion({
      nonce: challenge.nonce,
      credentialId: CREDENTIAL_ID,
      privateKey,
      counter: 1,
      origin: 'https://evil.example',
    })
    const result = await AuthService.verifyStepUpAssertion({
      nonce: challenge.nonce,
      userId: 'user-1',
      ...assertion,
    })
    expect(result.stepUpSessionId).toBeNull()
  })

  it('rejects an assertion whose rpIdHash does not match WEBAUTHN_RP_ID', async () => {
    const { privateKey } = await registerCredential('user-1', CREDENTIAL_ID)
    const challenge = await AuthService.issueStepUpChallenge('user-1')
    const assertion = buildAssertion({
      nonce: challenge.nonce,
      credentialId: CREDENTIAL_ID,
      privateKey,
      counter: 1,
      rpId: 'other.example',
    })
    const result = await AuthService.verifyStepUpAssertion({
      nonce: challenge.nonce,
      userId: 'user-1',
      ...assertion,
    })
    expect(result.stepUpSessionId).toBeNull()
  })

  it('rejects a counter regression', async () => {
    const { privateKey } = await registerCredential('user-1', CREDENTIAL_ID, 5)
    const challenge = await AuthService.issueStepUpChallenge('user-1')
    const assertion = buildAssertion({
      nonce: challenge.nonce,
      credentialId: CREDENTIAL_ID,
      privateKey,
      counter: 5,
    })
    const result = await AuthService.verifyStepUpAssertion({
      nonce: challenge.nonce,
      userId: 'user-1',
      ...assertion,
    })
    expect(result.stepUpSessionId).toBeNull()
  })

  it('rejects an unregistered credential', async () => {
    const challenge = await AuthService.issueStepUpChallenge('user-1')
    const { privateKey } = generateKeyPair()
    const assertion = buildAssertion({
      nonce: challenge.nonce,
      credentialId: 'unregistered-credential-id',
      privateKey,
      counter: 1,
    })
    const result = await AuthService.verifyStepUpAssertion({
      nonce: challenge.nonce,
      userId: 'user-1',
      ...assertion,
    })
    expect(result.stepUpSessionId).toBeNull()
  })

  it('rejects a credential owned by another user', async () => {
    const { privateKey } = await registerCredential('user-1', CREDENTIAL_ID)
    const challenge = await AuthService.issueStepUpChallenge('user-2')
    const assertion = buildAssertion({
      nonce: challenge.nonce,
      credentialId: CREDENTIAL_ID,
      privateKey,
      counter: 1,
    })
    const result = await AuthService.verifyStepUpAssertion({
      nonce: challenge.nonce,
      userId: 'user-2',
      ...assertion,
    })
    expect(result.stepUpSessionId).toBeNull()
  })

  it('enforces user verification when configured', async () => {
    process.env.WEBAUTHN_REQUIRE_UV = 'true'
    try {
      const { privateKey } = await registerCredential('user-1', CREDENTIAL_ID)
      const challenge = await AuthService.issueStepUpChallenge('user-1')

      const withoutUv = buildAssertion({
        nonce: challenge.nonce,
        credentialId: CREDENTIAL_ID,
        privateKey,
        counter: 1,
        flags: 0x01,
      })
      const rejected = await AuthService.verifyStepUpAssertion({
        nonce: challenge.nonce,
        userId: 'user-1',
        ...withoutUv,
      })
      expect(rejected.stepUpSessionId).toBeNull()

      const challenge2 = await AuthService.issueStepUpChallenge('user-1')
      const withUv = buildAssertion({
        nonce: challenge2.nonce,
        credentialId: CREDENTIAL_ID,
        privateKey,
        counter: 2,
        flags: 0x05,
      })
      const accepted = await AuthService.verifyStepUpAssertion({
        nonce: challenge2.nonce,
        userId: 'user-1',
        ...withUv,
      })
      expect(accepted.stepUpSessionId).toBeTruthy()
    } finally {
      process.env.WEBAUTHN_REQUIRE_UV = 'false'
    }
  })

  it('issues a single-use session on a valid assertion', async () => {
    const { privateKey } = await registerCredential('user-1', CREDENTIAL_ID)
    const challenge = await AuthService.issueStepUpChallenge('user-1', 'cancel-vault')
    const assertion = buildAssertion({
      nonce: challenge.nonce,
      credentialId: CREDENTIAL_ID,
      privateKey,
      counter: 1,
    })

    const result = await AuthService.verifyStepUpAssertion({
      nonce: challenge.nonce,
      userId: 'user-1',
      ...assertion,
    })
    expect(result.stepUpSessionId).toBeTruthy()
    expect(result.stepUpSessionId).not.toEqual(challenge.nonce)

    // Session is bound to the original action.
    expect(
      await AuthService.validateStepUpSession(result.stepUpSessionId!, 300, 'other-action'),
    ).toBeNull()

    const first = await AuthService.validateStepUpSession(
      result.stepUpSessionId!,
      300,
      'cancel-vault',
    )
    expect(first).toEqual({ userId: 'user-1', sessionId: result.stepUpSessionId })

    const second = await AuthService.validateStepUpSession(
      result.stepUpSessionId!,
      300,
      'cancel-vault',
    )
    expect(second).toBeNull()
  })

  it('consumes the challenge nonce once', async () => {
    const { privateKey } = await registerCredential('user-1', CREDENTIAL_ID)
    const challenge = await AuthService.issueStepUpChallenge('user-1')

    const firstAssertion = buildAssertion({
      nonce: challenge.nonce,
      credentialId: CREDENTIAL_ID,
      privateKey,
      counter: 1,
    })
    const first = await AuthService.verifyStepUpAssertion({
      nonce: challenge.nonce,
      userId: 'user-1',
      ...firstAssertion,
    })
    expect(first.stepUpSessionId).toBeTruthy()

    const replayAssertion = buildAssertion({
      nonce: challenge.nonce,
      credentialId: CREDENTIAL_ID,
      privateKey,
      counter: 2,
    })
    const replay = await AuthService.verifyStepUpAssertion({
      nonce: challenge.nonce,
      userId: 'user-1',
      ...replayAssertion,
    })
    expect(replay.stepUpSessionId).toBeNull()
  })
})

describe('WebAuthn registration ceremony', () => {
  it('verifies a none attestation and stores the credential', async () => {
    setStepUpStore(new InMemoryStepUpStore())
    credentialStore.clear()

    const { cose } = generateKeyPair()
    const userId = 'user-reg'
    const credentialIdBytes = Buffer.from('credential-registration-1')
    const challenge = await AuthService.issueWebAuthnRegistrationChallenge(userId)

    const attested = Buffer.concat([
      Buffer.alloc(16),
      (() => {
        const len = Buffer.alloc(2)
        len.writeUInt16BE(credentialIdBytes.length)
        return len
      })(),
      credentialIdBytes,
      cose,
    ])
    const authData = Buffer.concat([
      crypto.createHash('sha256').update(RP_ID).digest(),
      Buffer.from([0x41]), // UP | AT
      Buffer.from([0, 0, 0, 0]),
      attested,
    ])
    const clientData = Buffer.from(
      JSON.stringify({
        type: 'webauthn.create',
        challenge: challenge.nonce,
        origin: ORIGIN,
      }),
    )
    const attestationObject = encodeCbor(
      new Map<string, unknown>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData],
      ]),
    )

    const result = await AuthService.verifyWebAuthnRegistration({
      nonce: challenge.nonce,
      userId,
      clientDataJSON: clientData.toString('base64url'),
      attestationObject: attestationObject.toString('base64url'),
    })

    const expectedCredentialId = credentialIdBytes.toString('base64url')
    expect(result).toEqual({ registered: true, credentialId: expectedCredentialId })
    expect(credentialStore.has(expectedCredentialId)).toBe(true)
    expect(credentialStore.get(expectedCredentialId)!.publicKey).toBe(cose.toString('base64url'))
  })

  it('rejects an attestation for the wrong challenge', async () => {
    setStepUpStore(new InMemoryStepUpStore())
    credentialStore.clear()

    const { cose } = generateKeyPair()
    const userId = 'user-reg'
    const credentialIdBytes = Buffer.from('credential-registration-2')
    const challenge = await AuthService.issueWebAuthnRegistrationChallenge(userId)

    const attested = Buffer.concat([
      Buffer.alloc(16),
      (() => {
        const len = Buffer.alloc(2)
        len.writeUInt16BE(credentialIdBytes.length)
        return len
      })(),
      credentialIdBytes,
      cose,
    ])
    const authData = Buffer.concat([
      crypto.createHash('sha256').update(RP_ID).digest(),
      Buffer.from([0x41]),
      Buffer.from([0, 0, 0, 0]),
      attested,
    ])
    const clientData = Buffer.from(
      JSON.stringify({
        type: 'webauthn.create',
        challenge: 'wrong-challenge',
        origin: ORIGIN,
      }),
    )
    const attestationObject = encodeCbor(
      new Map<string, unknown>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData],
      ]),
    )

    const result = await AuthService.verifyWebAuthnRegistration({
      nonce: challenge.nonce,
      userId,
      clientDataJSON: clientData.toString('base64url'),
      attestationObject: attestationObject.toString('base64url'),
    })
    expect(result.registered).toBe(false)
    expect(credentialStore.size).toBe(0)
  })
})
