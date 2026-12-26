import { httpMetricsMiddleware } from './observability/httpMetrics.js';
import { tracingMiddleware } from './observability/tracingMiddleware.js';
import cors from 'cors'
import express from 'express'
import helmet from 'helmet'
import { config } from './config/index.js'
import { corsOptions } from './config/cors.js'
import { requestLogger } from './middleware/requestLogger.js'
import { AUTH_JSON_MAX_BYTES, JOBS_JSON_MAX_BYTES, OAUTH_JSON_MAX_BYTES } from './middleware/requestBodyLimits.js'
import { adminRouter } from './routes/admin.js'
import { notificationsRouter } from './routes/notifications.js'
import { metricsRouter } from './routes/metrics.js'
import { metricsAuth } from './middleware/metricsAuth.js'
import { metricsRateLimiter } from './middleware/rateLimiter.js'
import webhookRouter from './routes/webhooks.js'
import { errorHandler } from './middleware/errorHandler.js'
import { mountVersionedRoute } from './middleware/versioning.js'

export const app = express()

// ── Trust proxy ────────────────────────────────────────────────────────────
// Must be set before any middleware that reads req.ip so that Express
// resolves the real client IP from the correct X-Forwarded-For position.
// The value is controlled by the TRUST_PROXY env var (default: "false").
// See docs/configuration.md for the full list of accepted values and the
// security implications of each.
{
  const raw = config.trustProxy
  // Convert the string to the type Express expects:
  //   "true"/"false" → boolean, a numeric string → number, else keep as string.
  let trustProxyValue: string | number | boolean = raw
  if (raw === 'true') trustProxyValue = true
  else if (raw === 'false') trustProxyValue = false
  else {
    const asNumber = Number(raw)
    if (!isNaN(asNumber) && String(asNumber) === raw) trustProxyValue = asNumber
  }
  app.set('trust proxy', trustProxyValue)
}
app.use(httpMetricsMiddleware);
app.use(tracingMiddleware);
// Access log + correlation ID. Mounted after tracingMiddleware and before the
// routers so req.correlationId exists in every handler and on every response.
app.use(requestLogger);

// ---------------------------------------------------------------------------
// Helmet — API-only hardened configuration
//
// Tradeoffs vs helmet() defaults:
//
// contentSecurityPolicy:
//   Default helmet CSP is browser-oriented (allows 'self' scripts/styles).
//   An API never serves HTML, so we set the most restrictive directives:
//   default-src 'none' blocks every fetch/script/style/frame.
//   frame-ancestors 'none' replaces X-Frame-Options (deprecated in favour of CSP).
//   This gives defence-in-depth if a misconfigured client ever renders a response.
//
// crossOriginEmbedderPolicy (COEP):
//   Default: enabled (require-corp). Fine for APIs; kept on.
//
// crossOriginOpenerPolicy (COOP):
//   Default: same-origin. Fine for APIs; kept on.
//
// crossOriginResourcePolicy (CORP):
//   Default: same-origin. Overridden to same-site so internal micro-services
//   on the same domain can fetch without CORS pre-flight overhead.
//   Change to 'cross-origin' only if public CDN access is needed.
//
// referrerPolicy:
//   Default: no-referrer. Kept — no referrer is correct for an API.
//
// strictTransportSecurity (HSTS):
//   Default: max-age=15552000 (180 days), no includeSubDomains.
//   Bumped to 1 year (HSTS preload minimum) and includeSubDomains added.
//   Do NOT set preload:true unless the domain is submitted to the HSTS preload list.
//
// xContentTypeOptions:
//   Default: nosniff. Kept — prevents MIME-sniffing attacks.
//
// xDnsPrefetchControl:
//   Default: off. Kept — suppresses speculative DNS lookups.
//
// xDownloadOptions:
//   Default: noopen. Kept — IE8 guard, harmless on modern stacks.
//
// xFrameOptions:
//   Disabled — superseded by CSP frame-ancestors above. Sending both is
//   redundant and can confuse some proxies.
//
// xPermittedCrossDomainPolicies:
//   Default: none. Kept — blocks Adobe Flash/PDF cross-domain reads.
//
// xPoweredBy:
//   helmet() removes X-Powered-By by default. Kept removed.
// ---------------------------------------------------------------------------
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        // Block every resource type — this server returns JSON, never HTML.
        defaultSrc: ["'none'"],
        // Disallow framing in any context.
        frameAncestors: ["'none'"],
        // Explicit no-op for completeness; implied by default-src 'none'.
        scriptSrc: ["'none'"],
        styleSrc: ["'none'"],
        imgSrc: ["'none'"],
        connectSrc: ["'none'"],
        fontSrc: ["'none'"],
        objectSrc: ["'none'"],
        mediaSrc: ["'none'"],
        formAction: ["'none'"],
      },
    },

    // COEP: require-corp — keep default.
    crossOriginEmbedderPolicy: true,

    // COOP: same-origin — keep default.
    crossOriginOpenerPolicy: { policy: 'same-origin' },

    // CORP: same-site allows same-domain micro-services without CORS preflight.
    crossOriginResourcePolicy: { policy: 'same-site' },

    // Referrer: no-referrer — keep default.
    referrerPolicy: { policy: 'no-referrer' },

    // HSTS: 1-year max-age + includeSubDomains (preload-ready but not submitted).
    strictTransportSecurity: {
      maxAge: 31_536_000, // 365 days in seconds
      includeSubDomains: true,
      // preload: true — omit until domain is registered in the HSTS preload list.
    },

    // nosniff — keep default.
    xContentTypeOptions: true,

    // DNS prefetch off — keep default.
    xDnsPrefetchControl: { allow: false },

    // IE8 download guard — keep default.
    xDownloadOptions: true,

    // Disable X-Frame-Options: CSP frame-ancestors supersedes it.
    xFrameOptions: false,

    // Flash/PDF cross-domain block — keep default.
    xPermittedCrossDomainPolicies: { permittedPolicies: 'none' },
  }),
)

app.use(cors(corsOptions))

// Route-specific parsers must run before the global parser so tighter limits
// still apply to chunked requests that omit Content-Length.
// Limits apply to both the legacy and versioned paths.
app.use('/api/auth', express.json({ limit: AUTH_JSON_MAX_BYTES }))
app.use('/api/v1/auth', express.json({ limit: AUTH_JSON_MAX_BYTES }))
app.use('/api/oauth', express.json({ limit: OAUTH_JSON_MAX_BYTES }))
app.use('/api/v1/oauth', express.json({ limit: OAUTH_JSON_MAX_BYTES }))
app.use('/api/jobs/enqueue', express.json({ limit: JOBS_JSON_MAX_BYTES }))
app.use('/api/v1/jobs/enqueue', express.json({ limit: JOBS_JSON_MAX_BYTES }))
app.use(express.json())

app.use((_req, res, next) => {
  res.setHeader('X-Timezone', 'UTC')
  next()
})

// ── Core routes ─────────────────────────────────────────────────────────────
mountVersionedRoute(app, '/api/admin', '/api/v1/admin', adminRouter)
mountVersionedRoute(app, '/api/notifications', '/api/v1/notifications', notificationsRouter)

// Metrics endpoint — scraper-authenticated and rate-limited
mountVersionedRoute(app, '/api/metrics', '/api/v1/metrics', metricsAuth, metricsRateLimiter, metricsRouter)

// Webhook subscriber management — org-scoped
mountVersionedRoute(app, '/api/webhooks', '/api/v1/webhooks', webhookRouter)

// ── Error handling (must be last) ────────────────────────────────────────────
app.use(errorHandler)

// Additional routes are mounted in index.ts
