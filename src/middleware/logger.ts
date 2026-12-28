import { randomUUID } from 'node:crypto'
import pino, { Logger } from 'pino'
import { config } from '../config/index.js'

/**
 * Creates a configured Pino logger instance with:
 * - Automatic redaction of sensitive fields
 * - Pretty-printing in development
 * - Correlation ID support
 * - Structured JSON output for log aggregators
 *
 * Redacted paths cover:
 * - Authorization headers
 * - Passwords and tokens
 * - API keys and secrets — both camelCase and snake_case variants
 * - Cookies
 * - Email addresses
 * - Vault-related sensitive data (creator, destinations)
 * - OAuth fields: client_secret (POST /api/oauth/token uses snake_case per RFC 6749)
 * - Webhook fields: secret, new_secret (adminWebhooks rotate-secret uses snake_case)
 */
export function createLogger(): Logger {
  const isDev = config.nodeEnv === 'development'

  const pinoConfig: pino.LoggerOptions = {
    level: config.logLevel || 'info',
    base: {
      service: 'disciplr-backend',
    },
    // Redact sensitive paths from the entire log object
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-api-key"]',
        'req.body.password',
        'req.body.token',
        'req.body.accessToken',
        'req.body.refreshToken',
        'req.body.apiKey',
        'req.body.api_key',
        'req.body.secret',
        // snake_case: POST /api/admin/webhooks/subscribers/:id/rotate-secret sends { new_secret }
        'req.body.new_secret',
        'req.body.clientSecret',
        // snake_case: POST /api/oauth/token sends { client_secret } per RFC 6749
        'req.body.client_secret',
        'req.body.creator',
        'req.body.successDestination',
        'req.body.failureDestination',
        'req.body.email',
        'res.headers.authorization',
        'res.headers.cookie',
        'res.headers["x-api-key"]',
        'err.authorization',
        'err.password',
        'err.token',
        'err.apiKey',
        'err.secret',
        'metadata.authorization',
        'metadata.password',
        'metadata.token',
        'metadata.apiKey',
        'metadata.secret',
        'user.email',
        'user.password',
        'user.apiKey',
        'vault.creator',
        'vault.successDestination',
        'vault.failureDestination',
      ],
      remove: false, // Replace with placeholder instead of removing
    },
    // Enable pretty printing in development
    transport: isDev
      ? {
          target: 'pino-pretty',
          options: {
            colorize: true,
            singleLine: false,
            translateTime: 'SYS:standard',
            messageFormat: '{levelLabel} {msg}',
            ignore: 'pid,hostname',
          },
        }
      : undefined,
  }

  return pino(pinoConfig)
}

/**
 * Default logger instance
 */
export const logger = createLogger()

/**
 * Attach a correlation ID to logs within a scope
 */
export function withCorrelationId(
  logger: Logger,
  correlationId: string,
): Logger {
  return logger.child({ correlationId })
}

/**
 * Allowed inbound correlation ID format: 1–128 URL-safe characters.
 * Rejects CR/LF and other control characters so a client cannot inject
 * forged lines into logs or response headers.
 */
export const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/

/**
 * Extract or generate a correlation ID from request headers.
 *
 * Header priority: x-correlation-id > x-request-id.
 * An inbound value is accepted only when it matches CORRELATION_ID_PATTERN;
 * otherwise it is ignored. Falls back to randomUUID() (crypto-grade,
 * collision-resistant) when no valid header is present.
 */
export function getOrGenerateCorrelationId(
  req: { headers: Record<string, string | string[] | undefined> },
): string {
  const headers = req?.headers ?? {}
  const candidates = [headers['x-correlation-id'], headers['x-request-id']]

  for (const candidate of candidates) {
    if (typeof candidate === 'string' && CORRELATION_ID_PATTERN.test(candidate)) {
      return candidate
    }
  }

  return randomUUID()
}
