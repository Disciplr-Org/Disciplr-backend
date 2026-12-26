import { describe, it, expect, afterEach, jest } from '@jest/globals'
import type { Request, Response, NextFunction } from 'express'
import { UserRole } from '../types/user.js'
import { enforceRBAC, requireAdmin, requireVerifier, requireUser } from '../middleware/rbac.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal Express-compatible mock request. */
const makeReq = (user?: { userId: string; role: UserRole }): Partial<Request> => ({
  user: user as Request['user'],
  originalUrl: '/test-path',
  method: 'GET',
  body: { sensitive: 'should-not-appear-in-log' },
})

/** Build a mock response with chained status().json() spies. */
const makeRes = () => {
  const json = jest.fn<any>()
  const status = jest.fn<any>().mockReturnValue({ json })
  return { status, json, _json: json } as unknown as Response & {
    status: jest.Mock
    _json: jest.Mock
  }
}

const makeNext = () => jest.fn<NextFunction>()

// ---------------------------------------------------------------------------
// console.warn spy — set up fresh for each test, restored in afterEach
// ---------------------------------------------------------------------------

let warnSpy: ReturnType<typeof jest.spyOn>

afterEach(() => {
  warnSpy?.mockRestore()
  jest.clearAllMocks()
})

const captureWarn = () => {
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
  return warnSpy
}

/** Parse the first JSON string passed to console.warn. */
const firstWarnPayload = (): Record<string, unknown> => {
  const call = warnSpy.mock.calls[0]
  expect(call).toBeDefined()
  return JSON.parse(call[0] as string)
}

// ---------------------------------------------------------------------------
// 1. Missing req.user → 401, never calls next, logs missing_user
// ---------------------------------------------------------------------------

describe('enforceRBAC – missing req.user', () => {
  it('responds 401 { error: "Unauthorized" }', () => {
    const warn = captureWarn()
    const req = makeReq(undefined) as Request
    const res = makeRes()
    const next = makeNext()

    enforceRBAC({ allow: [UserRole.ADMIN] })(req, res as Response, next as unknown as NextFunction)

    expect(res.status).toHaveBeenCalledWith(401)
    expect(res._json).toHaveBeenCalledWith({ error: 'Unauthorized' })
    expect(next).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('logs event security.rbac_denied with reason missing_user', () => {
    captureWarn()
    const req = makeReq(undefined) as Request
    const res = makeRes()
    const next = makeNext()

    enforceRBAC({ allow: [UserRole.ADMIN] })(req, res as Response, next as unknown as NextFunction)

    const payload = firstWarnPayload()
    expect(payload.event).toBe('security.rbac_denied')
    expect(payload.reason).toBe('missing_user')
  })

  it('log line does not include the request body', () => {
    captureWarn()
    const req = makeReq(undefined) as Request
    const res = makeRes()
    const next = makeNext()

    enforceRBAC({ allow: [UserRole.ADMIN] })(req, res as Response, next as unknown as NextFunction)

    const raw = warnSpy.mock.calls[0][0] as string
    expect(raw).not.toContain('should-not-appear-in-log')
  })
})

// ---------------------------------------------------------------------------
// 2. Insufficient role → 403, never calls next, logs insufficient_role
// ---------------------------------------------------------------------------

describe('enforceRBAC – insufficient role', () => {
  it('responds 403 when role is not in allow list', () => {
    captureWarn()
    const req = makeReq({ userId: 'u1', role: UserRole.USER }) as Request
    const res = makeRes()
    const next = makeNext()

    enforceRBAC({ allow: [UserRole.ADMIN] })(req, res as Response, next as unknown as NextFunction)

    expect(res.status).toHaveBeenCalledWith(403)
    const body = (res._json.mock.calls[0] as [Record<string, unknown>])[0]
    expect(body.error).toBe('Forbidden')
    expect(typeof body.message).toBe('string')
    expect((body.message as string)).toContain('Requires role:')
    expect(next).not.toHaveBeenCalled()
  })

  it('logs event security.rbac_denied with reason insufficient_role', () => {
    captureWarn()
    const req = makeReq({ userId: 'u1', role: UserRole.USER }) as Request
    const res = makeRes()
    const next = makeNext()

    enforceRBAC({ allow: [UserRole.ADMIN] })(req, res as Response, next as unknown as NextFunction)

    const payload = firstWarnPayload()
    expect(payload.event).toBe('security.rbac_denied')
    expect(payload.reason).toBe('insufficient_role')
  })

  it('log line does not include the request body', () => {
    captureWarn()
    const req = makeReq({ userId: 'u1', role: UserRole.USER }) as Request
    const res = makeRes()
    const next = makeNext()

    enforceRBAC({ allow: [UserRole.ADMIN] })(req, res as Response, next as unknown as NextFunction)

    const raw = warnSpy.mock.calls[0][0] as string
    expect(raw).not.toContain('should-not-appear-in-log')
  })
})

// ---------------------------------------------------------------------------
// 3. Allowed role → calls next(), never touches res
// ---------------------------------------------------------------------------

describe('enforceRBAC – allowed role', () => {
  it('calls next() and does not touch res when role is in allow list', () => {
    captureWarn()
    const req = makeReq({ userId: 'u1', role: UserRole.ADMIN }) as Request
    const res = makeRes()
    const next = makeNext()

    enforceRBAC({ allow: [UserRole.ADMIN] })(req, res as Response, next as unknown as NextFunction)

    expect(next).toHaveBeenCalledTimes(1)
    expect(res.status).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// 4. requireAdmin – matrix over every UserRole
// ---------------------------------------------------------------------------

describe('requireAdmin', () => {
  const cases: [UserRole, boolean][] = Object.values(UserRole).map((role) => [
    role,
    role === UserRole.ADMIN,
  ])

  it.each(cases)('role %s → allowed=%s', (role, shouldAllow) => {
    captureWarn()
    const req = makeReq({ userId: 'u1', role }) as Request
    const res = makeRes()
    const next = makeNext()

    requireAdmin(req, res as Response, next as unknown as NextFunction)

    if (shouldAllow) {
      expect(next).toHaveBeenCalledTimes(1)
      expect(res.status).not.toHaveBeenCalled()
    } else {
      expect(next).not.toHaveBeenCalled()
      expect(res.status).toHaveBeenCalledWith(403)
    }
  })
})

// ---------------------------------------------------------------------------
// 5. requireVerifier – matrix over every UserRole
// ---------------------------------------------------------------------------

describe('requireVerifier', () => {
  const allowedRoles = new Set([UserRole.VERIFIER, UserRole.ADMIN])
  const cases: [UserRole, boolean][] = Object.values(UserRole).map((role) => [
    role,
    allowedRoles.has(role),
  ])

  it.each(cases)('role %s → allowed=%s', (role, shouldAllow) => {
    captureWarn()
    const req = makeReq({ userId: 'u1', role }) as Request
    const res = makeRes()
    const next = makeNext()

    requireVerifier(req, res as Response, next as unknown as NextFunction)

    if (shouldAllow) {
      expect(next).toHaveBeenCalledTimes(1)
      expect(res.status).not.toHaveBeenCalled()
    } else {
      // USER is rejected with 403
      expect(next).not.toHaveBeenCalled()
      expect(res.status).toHaveBeenCalledWith(403)
    }
  })

  it('rejects USER with 403', () => {
    captureWarn()
    const req = makeReq({ userId: 'u1', role: UserRole.USER }) as Request
    const res = makeRes()
    const next = makeNext()

    requireVerifier(req, res as Response, next as unknown as NextFunction)

    expect(res.status).toHaveBeenCalledWith(403)
    expect(next).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// 6. requireUser – matrix over every UserRole
// ---------------------------------------------------------------------------

describe('requireUser', () => {
  const allowedRoles = new Set([UserRole.USER, UserRole.VERIFIER, UserRole.ADMIN])
  const cases: [UserRole, boolean][] = Object.values(UserRole).map((role) => [
    role,
    allowedRoles.has(role),
  ])

  it.each(cases)('role %s → allowed=%s', (role, shouldAllow) => {
    captureWarn()
    const req = makeReq({ userId: 'u1', role }) as Request
    const res = makeRes()
    const next = makeNext()

    requireUser(req, res as Response, next as unknown as NextFunction)

    if (shouldAllow) {
      expect(next).toHaveBeenCalledTimes(1)
      expect(res.status).not.toHaveBeenCalled()
    } else {
      expect(next).not.toHaveBeenCalled()
      expect(res.status).toHaveBeenCalledWith(403)
    }
  })

  it('accepts VERIFIER', () => {
    captureWarn()
    const req = makeReq({ userId: 'u1', role: UserRole.VERIFIER }) as Request
    const res = makeRes()
    const next = makeNext()

    requireUser(req, res as Response, next as unknown as NextFunction)

    expect(next).toHaveBeenCalledTimes(1)
    expect(res.status).not.toHaveBeenCalled()
  })
})
