import type { Logger } from 'pino'
import type { AuthenticatedUser, ApiKeyAuthContext } from './auth.js'
import type { VerifierProfile } from '../services/verifiers.js'
import type { ConfirmationTokenEntry } from '../middleware/confirmationToken.js'

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthenticatedUser
      apiKeyAuth?: ApiKeyAuthContext
      verifier?: VerifierProfile
      orgId?: string
      correlationId?: string
      requestId?: string
      logger?: Logger
      confirmationTokenEntry?: ConfirmationTokenEntry
    }
  }
}

export {}
