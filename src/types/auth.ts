import { UserRole } from './user.js'

export interface AuthenticatedUser {
  userId: string
  sub?: string
}

export enum ApiScope {
  ReadAnalytics = 'read:analytics',
  ReadVaults = 'read:vaults',
  WriteAnalytics = 'write:analytics',
  WriteVaults = 'write:vaults',
}

export interface ApiKeyAuthContext {
  apiKeyId: string
  userId: string | null
  orgId: string | null
  scopes: ApiScope[]
  label: string
}

export interface ApiKeyRecord {
  id: string
  userId: string | null
  orgId: string | null
  keyHash: string
  label: string
  scopes: ApiScope[]
  createdAt: string
  revokedAt: string | null
  expiresAt?: string | null
  lastUsedAt?: string | null
  requestCount?: number
  lastIp?: string | null
  /** The key hash of the previous secret during a rotation grace window. */
  previousKeyHash?: string | null
  /** When the previous secret's grace window expires. */
  previousValidUntil?: string | null
}

export interface JWTPayload {
  userId: string
  role: UserRole
  walletAddress?: string
  email?: string
  jti?: string
  sub?: string
  iat?: number
  exp?: number
  isEnterprise?: boolean
  enterpriseId?: string
  impersonator?: string
}

declare global {
  namespace Express {
    interface Request {
      user?: JWTPayload
    }
  }
}
