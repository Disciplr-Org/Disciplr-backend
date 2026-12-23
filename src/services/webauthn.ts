import crypto, { type KeyObject } from 'node:crypto'

/**
 * Pure WebAuthn verification helpers (no database access).
 *
 * Supports:
 *  - assertion verification (webauthn.get) for ES256 (P-256) and EdDSA (Ed25519)
 *  - registration attestation verification (webauthn.create) for "none" and
 *    self/certificate "packed" attestations
 *  - authenticator data parsing and COSE -> JWK conversion using node:crypto
 */

export class WebAuthnVerificationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WebAuthnVerificationError'
  }
}

export interface WebAuthnConfig {
  origins: string[]
  rpId: string
  requireUp: boolean
  requireUv: boolean
}

const TRUE_LIKE = new Set(['1', 'true', 'yes', 'on'])
const FALSE_LIKE = new Set(['0', 'false', 'no', 'off'])

const normalizeOrigin = (origin: string): string =>
  origin.trim().replace(/\/+$/, '').toLowerCase()

export function getWebAuthnConfig(): WebAuthnConfig {
  const originsRaw = process.env.WEBAUTHN_ORIGINS ?? 'http://localhost:3000'
  const origins = originsRaw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)

  const rpId = (process.env.WEBAUTHN_RP_ID ?? 'localhost').trim() || 'localhost'

  const upRaw = process.env.WEBAUTHN_REQUIRE_UP
  const requireUp = upRaw === undefined || upRaw === '' || !FALSE_LIKE.has(upRaw.trim().toLowerCase())

  const uvRaw = process.env.WEBAUTHN_REQUIRE_UV
  const userVerification = (process.env.WEBAUTHN_USER_VERIFICATION ?? '').trim().toLowerCase()
  const requireUv =
    (uvRaw !== undefined && TRUE_LIKE.has(uvRaw.trim().toLowerCase())) ||
    userVerification === 'required'

  return { origins, rpId, requireUp, requireUv }
}

export const base64UrlEncode = (data: Buffer | Uint8Array): string =>
  Buffer.from(data).toString('base64url')

export const base64UrlDecode = (value: string): Buffer =>
  Buffer.from(value, 'base64url')

/** Decode an HTTP WebAuthn field (base64url string) or pass a Buffer through. */
const fieldToBytes = (value: Buffer | Uint8Array | string): Buffer => {
  if (Buffer.isBuffer(value)) return value
  if (typeof value === 'string') return Buffer.from(value, 'base64url')
  return Buffer.from(value)
}

/** clientDataJSON may be sent base64url-encoded or as raw JSON text. */
const clientDataToBytes = (value: Buffer | Uint8Array | string): Buffer => {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  const trimmed = value.trim()
  if (trimmed.startsWith('{')) return Buffer.from(trimmed, 'utf8')
  return Buffer.from(trimmed, 'base64url')
}

// ── Minimal CBOR decoder (definite-length only; enough for COSE + attestation) ─

interface CborDecodeResult {
  value: unknown
  offset: number
}

export function decodeCbor(input: Buffer, start = 0): CborDecodeResult {
  if (start < 0 || start >= input.length) {
    throw new WebAuthnVerificationError('Truncated CBOR data')
  }

  let offset = start
  const initial = input[offset++]
  const major = initial >> 5
  const additional = initial & 0x1f

  const ensure = (needed: number) => {
    if (offset + needed > input.length) {
      throw new WebAuthnVerificationError('Truncated CBOR data')
    }
  }

  const readLength = (): number => {
    if (additional < 24) return additional
    if (additional === 24) {
      ensure(1)
      return input[offset++]
    }
    if (additional === 25) {
      ensure(2)
      const value = input.readUInt16BE(offset)
      offset += 2
      return value
    }
    if (additional === 26) {
      ensure(4)
      const value = input.readUInt32BE(offset)
      offset += 4
      return value
    }
    if (additional === 27) {
      ensure(8)
      const value = Number(input.readBigUInt64BE(offset))
      offset += 8
      return value
    }
    throw new WebAuthnVerificationError('Indefinite-length CBOR is not supported')
  }

  switch (major) {
    case 0:
      return { value: readLength(), offset }
    case 1:
      return { value: -1 - readLength(), offset }
    case 2: {
      const length = readLength()
      ensure(length)
      const value = input.subarray(offset, offset + length)
      return { value, offset: offset + length }
    }
    case 3: {
      const length = readLength()
      ensure(length)
      const value = input.subarray(offset, offset + length).toString('utf8')
      return { value, offset: offset + length }
    }
    case 4: {
      const length = readLength()
      const items: unknown[] = []
      for (let i = 0; i < length; i += 1) {
        const decoded = decodeCbor(input, offset)
        items.push(decoded.value)
        offset = decoded.offset
      }
      return { value: items, offset }
    }
    case 5: {
      const length = readLength()
      const map = new Map<unknown, unknown>()
      for (let i = 0; i < length; i += 1) {
        const key = decodeCbor(input, offset)
        offset = key.offset
        const value = decodeCbor(input, offset)
        offset = value.offset
        map.set(key.value, value.value)
      }
      return { value: map, offset }
    }
    case 6: {
      // Tag: skip the tag number and decode the tagged value.
      readLength()
      return decodeCbor(input, offset)
    }
    case 7: {
      if (additional === 20) return { value: false, offset }
      if (additional === 21) return { value: true, offset }
      if (additional === 22) return { value: null, offset }
      if (additional === 23) return { value: undefined, offset }
      if (additional === 24) {
        ensure(1)
        return { value: input[offset++], offset }
      }
      if (additional === 25) {
        ensure(2)
        const half = input.readUInt16BE(offset)
        offset += 2
        return { value: decodeHalfFloat(half), offset }
      }
      if (additional === 26) {
        ensure(4)
        const value = input.readFloatBE(offset)
        offset += 4
        return { value, offset }
      }
      if (additional === 27) {
        ensure(8)
        const value = input.readDoubleBE(offset)
        offset += 8
        return { value, offset }
      }
      throw new WebAuthnVerificationError('Unsupported CBOR simple value')
    }
    default:
      throw new WebAuthnVerificationError('Invalid CBOR major type')
  }
}

function decodeHalfFloat(half: number): number {
  const sign = (half & 0x8000) ? -1 : 1
  const exponent = (half >> 10) & 0x1f
  const mantissa = half & 0x03ff
  if (exponent === 0) return sign * Math.pow(2, -14) * (mantissa / 1024)
  if (exponent === 31) return mantissa === 0 ? sign * Infinity : NaN
  return sign * Math.pow(2, exponent - 15) * (1 + mantissa / 1024)
}

const mapGet = (map: unknown, key: number | string): unknown => {
  if (map instanceof Map) return map.get(key)
  if (map && typeof map === 'object') {
    return (map as Record<string, unknown>)[String(key)]
  }
  return undefined
}

const mapSize = (map: unknown): number => {
  if (map instanceof Map) return map.size
  if (map && typeof map === 'object') return Object.keys(map as Record<string, unknown>).length
  return 0
}

// ── Authenticator data ────────────────────────────────────────────────────────

export interface AuthenticatorFlags {
  up: boolean
  uv: boolean
  be: boolean
  bs: boolean
  at: boolean
  ed: boolean
}

export interface AttestedCredentialData {
  aaguid: Buffer
  credentialId: Buffer
  credentialPublicKey: Buffer
  attestationObject: unknown
}

export interface ParsedAuthenticatorData {
  rpIdHash: Buffer
  flagsByte: number
  flags: AuthenticatorFlags
  signCount: number
  attestedCredentialData?: AttestedCredentialData
  extensions?: Buffer
}

export function parseAuthenticatorData(data: Buffer): ParsedAuthenticatorData {
  if (data.length < 37) {
    throw new WebAuthnVerificationError('Authenticator data is too short')
  }

  const rpIdHash = Buffer.from(data.subarray(0, 32))
  const flagsByte = data[32]
  const signCount = data.readUInt32BE(33)
  const flags: AuthenticatorFlags = {
    up: (flagsByte & 0x01) !== 0,
    uv: (flagsByte & 0x04) !== 0,
    be: (flagsByte & 0x08) !== 0,
    bs: (flagsByte & 0x10) !== 0,
    at: (flagsByte & 0x40) !== 0,
    ed: (flagsByte & 0x80) !== 0,
  }

  let offset = 37
  let attestedCredentialData: AttestedCredentialData | undefined

  if (flags.at) {
    if (offset + 18 > data.length) {
      throw new WebAuthnVerificationError('Attested credential data is truncated')
    }
    const aaguid = Buffer.from(data.subarray(offset, offset + 16))
    offset += 16
    const credentialIdLength = data.readUInt16BE(offset)
    offset += 2
    if (offset + credentialIdLength > data.length) {
      throw new WebAuthnVerificationError('Credential ID is truncated')
    }
    const credentialId = Buffer.from(data.subarray(offset, offset + credentialIdLength))
    offset += credentialIdLength

    const coseKey = decodeCbor(data, offset)
    const credentialPublicKey = Buffer.from(data.subarray(offset, coseKey.offset))
    offset = coseKey.offset

    attestedCredentialData = {
      aaguid,
      credentialId,
      credentialPublicKey,
      attestationObject: coseKey.value,
    }
  }

  let extensions: Buffer | undefined
  if (flags.ed) {
    if (offset < data.length) {
      const decoded = decodeCbor(data, offset)
      extensions = Buffer.from(data.subarray(offset, decoded.offset))
      offset = decoded.offset
    }
  }

  if (offset !== data.length) {
    throw new WebAuthnVerificationError('Unexpected trailing bytes in authenticator data')
  }

  return {
    rpIdHash,
    flagsByte,
    flags,
    signCount,
    ...(attestedCredentialData ? { attestedCredentialData } : {}),
    ...(extensions ? { extensions } : {}),
  }
}

// ── COSE public key ──────────────────────────────────────────────────────────

export interface CoseKeyInfo {
  alg: number
  jwk: Record<string, string>
}

export function coseToJwk(cosePublicKey: Buffer | string): CoseKeyInfo {
  const bytes = typeof cosePublicKey === 'string' ? base64UrlDecode(cosePublicKey) : cosePublicKey
  const { value } = decodeCbor(bytes)

  const kty = mapGet(value, 1)
  const alg = mapGet(value, 3)
  const crv = mapGet(value, -1)

  if (kty === 2) {
    // EC2 / P-256 / ES256
    if (crv !== 1 || alg !== -7) {
      throw new WebAuthnVerificationError('Unsupported EC credential public key')
    }
    const x = mapGet(value, -2)
    const y = mapGet(value, -3)
    if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y)) {
      throw new WebAuthnVerificationError('Invalid EC credential public key coordinates')
    }
    return {
      alg: -7,
      jwk: {
        kty: 'EC',
        crv: 'P-256',
        x: x.toString('base64url'),
        y: y.toString('base64url'),
      },
    }
  }

  if (kty === 1) {
    // OKP / Ed25519 / EdDSA
    if (crv !== 6 || alg !== -8) {
      throw new WebAuthnVerificationError('Unsupported OKP credential public key')
    }
    const x = mapGet(value, -2)
    if (!Buffer.isBuffer(x)) {
      throw new WebAuthnVerificationError('Invalid OKP credential public key')
    }
    return {
      alg: -8,
      jwk: {
        kty: 'OKP',
        crv: 'Ed25519',
        x: x.toString('base64url'),
      },
    }
  }

  throw new WebAuthnVerificationError('Unsupported COSE key type')
}

export function coseToKeyObject(cosePublicKey: Buffer | string): KeyObject {
  const { jwk } = coseToJwk(cosePublicKey)
  return crypto.createPublicKey({ key: jwk as any, format: 'jwk' })
}

export function verifySignatureWithKey(
  key: KeyObject,
  alg: number,
  data: Buffer,
  signature: Buffer,
): boolean {
  try {
    if (alg === -7) {
      return crypto.verify('sha256', data, { key, dsaEncoding: 'der' }, signature)
    }
    if (alg === -8) {
      return crypto.verify(null, data, key, signature)
    }
    return false
  } catch {
    return false
  }
}

export interface VerifyAssertionSignatureInput {
  publicKey: string | Buffer
  authenticatorData: string | Buffer
  clientDataJSON: string | Buffer
  signature: string | Buffer
}

export function verifyAssertionSignature(input: VerifyAssertionSignatureInput): boolean {
  try {
    const keyBytes = typeof input.publicKey === 'string'
      ? base64UrlDecode(input.publicKey)
      : input.publicKey
    const { alg, jwk } = coseToJwk(keyBytes)
    const key = crypto.createPublicKey({ key: jwk as any, format: 'jwk' })

    const authenticatorData = fieldToBytes(input.authenticatorData)
    const clientDataJSON = fieldToBytes(input.clientDataJSON)
    const signature = fieldToBytes(input.signature)

    const clientDataHash = crypto.createHash('sha256').update(clientDataJSON).digest()
    const signedData = Buffer.concat([authenticatorData, clientDataHash])

    return verifySignatureWithKey(key, alg, signedData, signature)
  } catch {
    return false
  }
}

// ── Client data / origin / rpId validation ───────────────────────────────────

export interface ClientData {
  type?: unknown
  challenge?: unknown
  origin?: unknown
  [key: string]: unknown
}

function parseClientData(bytes: Buffer): ClientData {
  let parsed: unknown
  try {
    parsed = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new WebAuthnVerificationError('clientDataJSON is not valid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new WebAuthnVerificationError('clientDataJSON must be an object')
  }
  return parsed as ClientData
}

function challengeMatches(actual: string, expected: string): boolean {
  if (actual === expected) return true
  try {
    const actualBytes = base64UrlDecode(actual)
    const expectedBytes = base64UrlDecode(expected)
    return actualBytes.length > 0 && actualBytes.equals(expectedBytes)
  } catch {
    return false
  }
}

function validateClientData(
  clientData: ClientData,
  expectedType: 'webauthn.get' | 'webauthn.create',
  expectedNonce: string,
  config: WebAuthnConfig,
): void {
  if (clientData.type !== expectedType) {
    throw new WebAuthnVerificationError(`Unexpected clientData type: expected ${expectedType}`)
  }
  if (typeof clientData.challenge !== 'string' || !challengeMatches(clientData.challenge, expectedNonce)) {
    throw new WebAuthnVerificationError('Challenge does not match the issued nonce')
  }
  if (typeof clientData.origin !== 'string') {
    throw new WebAuthnVerificationError('Missing origin in clientDataJSON')
  }
  const normalizedOrigin = normalizeOrigin(clientData.origin)
  if (!config.origins.some((allowed) => normalizeOrigin(allowed) === normalizedOrigin)) {
    throw new WebAuthnVerificationError('Origin is not in the WEBAUTHN_ORIGINS allowlist')
  }
}

function validateRpIdAndFlags(authData: ParsedAuthenticatorData, config: WebAuthnConfig): void {
  const expectedRpIdHash = crypto.createHash('sha256').update(config.rpId, 'utf8').digest()
  if (!authData.rpIdHash.equals(expectedRpIdHash)) {
    throw new WebAuthnVerificationError('rpIdHash does not match WEBAUTHN_RP_ID')
  }
  if (config.requireUp && !authData.flags.up) {
    throw new WebAuthnVerificationError('User presence flag is required')
  }
  if (config.requireUv && !authData.flags.uv) {
    throw new WebAuthnVerificationError('User verification flag is required')
  }
}

// ── Assertion verification ───────────────────────────────────────────────────

export interface VerifyAssertionInput {
  publicKey: string | Buffer
  authenticatorData: string | Buffer
  clientDataJSON: string | Buffer
  signature: string | Buffer
  expectedNonce: string
  expectedType?: 'webauthn.get' | 'webauthn.create'
}

export interface VerifiedAssertion {
  clientData: ClientData
  authenticatorData: ParsedAuthenticatorData
}

export function verifyAssertion(input: VerifyAssertionInput): VerifiedAssertion {
  const config = getWebAuthnConfig()

  const clientDataBytes = clientDataToBytes(input.clientDataJSON)
  const authDataBytes = fieldToBytes(input.authenticatorData)
  const signatureBytes = fieldToBytes(input.signature)

  const clientData = parseClientData(clientDataBytes)
  validateClientData(
    clientData,
    input.expectedType ?? 'webauthn.get',
    input.expectedNonce,
    config,
  )

  const authenticatorData = parseAuthenticatorData(authDataBytes)
  validateRpIdAndFlags(authenticatorData, config)

  const signatureValid = verifyAssertionSignature({
    publicKey: input.publicKey,
    authenticatorData: authDataBytes,
    clientDataJSON: clientDataBytes,
    signature: signatureBytes,
  })
  if (!signatureValid) {
    throw new WebAuthnVerificationError('Invalid assertion signature')
  }

  return { clientData, authenticatorData }
}

// ── Registration attestation verification ────────────────────────────────────

export interface VerifyRegistrationAttestationInput {
  clientDataJSON: string | Buffer
  attestationObject: string | Buffer
  expectedNonce: string
  credentialId?: string
}

export interface VerifiedAttestation {
  credentialId: string
  publicKey: string
  fmt: string
}

export function verifyRegistrationAttestation(
  input: VerifyRegistrationAttestationInput,
): VerifiedAttestation {
  const config = getWebAuthnConfig()

  const clientDataBytes = clientDataToBytes(input.clientDataJSON)
  const attestationBytes = fieldToBytes(input.attestationObject)

  const parsed = decodeCbor(attestationBytes).value
  const fmt = mapGet(parsed, 'fmt')
  const attStmt = mapGet(parsed, 'attStmt')
  const authDataBytes = mapGet(parsed, 'authData')

  if (typeof fmt !== 'string' || !Buffer.isBuffer(authDataBytes)) {
    throw new WebAuthnVerificationError('Invalid attestation object')
  }

  const clientData = parseClientData(clientDataBytes)
  validateClientData(clientData, 'webauthn.create', input.expectedNonce, config)

  const authenticatorData = parseAuthenticatorData(authDataBytes)
  validateRpIdAndFlags(authenticatorData, config)

  const attested = authenticatorData.attestedCredentialData
  if (!authenticatorData.flags.at || !attested) {
    throw new WebAuthnVerificationError('Attestation is missing attested credential data')
  }

  if (fmt === 'none') {
    if (mapSize(attStmt) !== 0) {
      throw new WebAuthnVerificationError('none attestation must have an empty attStmt')
    }
  } else if (fmt === 'packed') {
    const alg = mapGet(attStmt, 'alg')
    const sig = mapGet(attStmt, 'sig')
    const x5c = mapGet(attStmt, 'x5c')
    if (typeof alg !== 'number' || !Buffer.isBuffer(sig)) {
      throw new WebAuthnVerificationError('Invalid packed attestation statement')
    }

    const clientDataHash = crypto.createHash('sha256').update(clientDataBytes).digest()
    const signedData = Buffer.concat([authDataBytes, clientDataHash])

    let key: KeyObject
    if (Array.isArray(x5c) && x5c.length > 0 && Buffer.isBuffer(x5c[0])) {
      const certificate = new crypto.X509Certificate(x5c[0])
      key = certificate.publicKey
    } else {
      const cose = coseToJwk(attested.credentialPublicKey)
      if (cose.alg !== alg) {
        throw new WebAuthnVerificationError('Packed attestation algorithm mismatch')
      }
      key = crypto.createPublicKey({ key: cose.jwk as any, format: 'jwk' })
    }

    if (!verifySignatureWithKey(key, alg, signedData, sig)) {
      throw new WebAuthnVerificationError('Invalid packed attestation signature')
    }
  } else {
    throw new WebAuthnVerificationError(`Unsupported attestation format: ${fmt}`)
  }

  const credentialId = base64UrlEncode(attested.credentialId)
  if (input.credentialId && input.credentialId !== credentialId) {
    throw new WebAuthnVerificationError('credentialId does not match attestation')
  }

  return {
    credentialId,
    publicKey: base64UrlEncode(attested.credentialPublicKey),
    fmt,
  }
}

