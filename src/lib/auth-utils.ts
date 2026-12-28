import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { createHash, randomUUID } from 'node:crypto';
import { Env, getEnv, getJwtKeys, JwtKey } from '../config/env.js';

// --------------- Secrets & Keys ---------------

// Backward‑compatible single‑secret constants (fallback for legacy env vars)
const ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || 'fallback-access-secret';
const REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'fallback-refresh-secret';

const DEFAULT_JWT_ISSUER = 'disciplr';
const DEFAULT_JWT_AUDIENCE = 'disciplr-api';

const DEFAULT_JWT_SECRET = 'change-me-in-production';

export const JWT_ISSUER = DEFAULT_JWT_ISSUER;
export const JWT_AUDIENCE = DEFAULT_JWT_AUDIENCE;

/**
 * Return the shared JWT secret used for signing and verifying OAuth tokens.
 *
 * Reads from the validated env (via `getEnv()`) when available, falling back
 * to `process.env.JWT_SECRET` for pre-init or test contexts.  The hardcoded
 * default is intentionally insecure — production deployments MUST set
 * `JWT_SECRET` in their environment.
 */
export function getJwtSecret(): string {
  try {
    return getEnv().JWT_SECRET;
  } catch {
    return process.env.JWT_SECRET ?? DEFAULT_JWT_SECRET;
  }
}

function getJwtClaimOptions(env?: Env) {
  let resolvedEnv: Env | undefined;
  if (env) {
    resolvedEnv = env;
  } else {
    try {
      resolvedEnv = getEnv();
    } catch {
      resolvedEnv = undefined;
    }
  }

  return {
    issuer: resolvedEnv?.JWT_ISSUER ?? DEFAULT_JWT_ISSUER,
    audience: resolvedEnv?.JWT_AUDIENCE ?? DEFAULT_JWT_AUDIENCE,
  };
}

const MIN_SECRET_LENGTH = 32;

/** Validate that JWT secrets meet minimum length requirements. */
export function validateJwtSecrets(): void {
  const isProduction = process.env.NODE_ENV === 'production';
  const problems: string[] = [];

  if (ACCESS_SECRET.length < MIN_SECRET_LENGTH) {
    problems.push(`JWT_ACCESS_SECRET is ${ACCESS_SECRET.length} chars (minimum ${MIN_SECRET_LENGTH})`);
  }
  if (REFRESH_SECRET.length < MIN_SECRET_LENGTH) {
    problems.push(`JWT_REFRESH_SECRET is ${REFRESH_SECRET.length} chars (minimum ${MIN_SECRET_LENGTH})`);
  }

  if (problems.length > 0) {
    const msg = `JWT secret validation failed:\n  • ${problems.join('\n  • ')}`;
    if (isProduction) {
      throw new Error(msg);
    } else {
      console.warn(`⚠️  ${msg}`);
    }
  }
}

// --------------- Password Hashing ---------------
export const hashPassword = async (password: string): Promise<string> => {
  return bcrypt.hash(password, 12);
};

export const comparePassword = async (password: string, hash: string): Promise<boolean> => {
  return bcrypt.compare(password, hash);
};

// --------------- Refresh Token Hashing ---------------
/** Hash a refresh token using SHA‑256. */
export const hashToken = (token: string): string => {
  return createHash('sha256').update(token).digest('hex');
};

/** Helper to pick the signing key.
 *  The current key is the one without a `retiredAt` value.
 *  If multiple active keys exist, the first one is used.
 */
function getCurrentKey(keys: JwtKey[]): JwtKey | undefined {
  if (!Array.isArray(keys)) return undefined;
  return keys.find((k) => !k.retiredAt);
}

/** Find a key by its kid.
 *  Throws if the key is unknown or retired.
 */
function findKeyByKid(keys: JwtKey[], kid: string): JwtKey {
  const key = keys.find((k) => k.kid === kid);
  if (!key) {
    throw new Error(`Unknown JWT kid: ${kid}`);
  }
  if (key.retiredAt && new Date() > key.retiredAt) {
    throw new Error(`JWT key ${kid} has been retired`);
  }
  return key;
}

// --------------- Duration Parsing ---------------
/**
 * Parse a JWT `expiresIn` value (e.g. `'30s'`, `'15m'`, `'1h'`, `'2d'`, or seconds)
 * into milliseconds. Falls back to `fallbackMs` (default 1 hour) if unparseable.
 */
export const parseExpiresInToMs = (
  val: string | number,
  fallbackMs = 60 * 60 * 1000,
): number => {
  if (typeof val === 'number') return val * 1000;
  // Accept formats like '30s', '15m', '1h', '2d' or a numeric string of seconds
  const m = /^([0-9]+)(s|m|h|d)$/.exec(val);
  if (m) {
    const n = Number(m[1]);
    switch (m[2]) {
      case 's':
        return n * 1000;
      case 'm':
        return n * 60 * 1000;
      case 'h':
        return n * 60 * 60 * 1000;
      case 'd':
        return n * 24 * 60 * 60 * 1000;
    }
  }
  if (/^[0-9]+$/.test(String(val))) return Number(val) * 1000;
  return fallbackMs;
};

// --------------- JWT Generation ---------------
export const generateAccessToken = (
  payload: { userId: string; role: string; jti?: string; impersonator?: string },
  env?: Env,
  options?: { expiresIn?: string | number },
): string => {
  let keys: JwtKey[] = [];
  let resolvedEnv: Env | undefined;
  try {
    resolvedEnv = env || getEnv();
    if (resolvedEnv) {
      keys = getJwtKeys(resolvedEnv);
    }
  } catch (e) {
    // ignore
  }
  const { issuer, audience } = getJwtClaimOptions(resolvedEnv);
  const expiresIn = (
    options?.expiresIn ??
    env?.JWT_ACCESS_EXPIRES_IN ??
    process.env.JWT_ACCESS_EXPIRES_IN ??
    resolvedEnv?.JWT_ACCESS_EXPIRES_IN ??
    '15m'
  ) as jwt.SignOptions['expiresIn'];
  const currentKey = getCurrentKey(keys);
  if (!currentKey) {
    // Fallback to single secret for legacy setups
    return jwt.sign({
      sub: payload.userId,
      role: payload.role,
      userId: payload.userId,
      ...(payload.jti && { jti: payload.jti }),
      ...(payload.impersonator && { impersonator: payload.impersonator }),
    }, ACCESS_SECRET, {
      expiresIn,
      issuer,
      audience,
    });
  }

  const fullPayload: Record<string, unknown> = {
    sub: payload.userId,
    role: payload.role,
    userId: payload.userId,
    ...(payload.jti && { jti: payload.jti }),
    ...(payload.impersonator && { impersonator: payload.impersonator }),
  };
  return jwt.sign(fullPayload, currentKey.secret, {
    expiresIn,
    issuer,
    audience,
    header: { kid: currentKey.kid, alg: 'HS256' },
  });
};

export const generateImpersonationToken = (
  impersonatorId: string,
  targetUserId: string,
  targetRole: string,
  options?: { jti?: string; expiresIn?: string | number },
  env?: Env,
): string => {
  const jti = options?.jti ?? randomUUID();
  const expiresIn = options?.expiresIn ?? process.env.JWT_IMPERSONATION_EXPIRES_IN ?? '15m';
  return generateAccessToken(
    {
      userId: targetUserId,
      role: targetRole,
      impersonator: impersonatorId,
      jti,
    },
    env,
    { expiresIn },
  );
};

export const generateRefreshToken = (payload: { userId: string; jti?: string }, env?: Env): string => {
  let keys: JwtKey[] = [];
  try {
    const resolvedEnv = env ?? getEnv();
    keys = getJwtKeys(resolvedEnv);
  } catch (e) {
    // ignore
  }
  const currentKey = getCurrentKey(keys);
  if (!currentKey) {
    return jwt.sign(payload, REFRESH_SECRET, {
      expiresIn: (process.env.JWT_REFRESH_EXPIRES_IN || '7d') as jwt.SignOptions['expiresIn'],
    });
  }
  return jwt.sign(payload, currentKey.secret, {
    expiresIn: (process.env.JWT_REFRESH_EXPIRES_IN || '7d') as jwt.SignOptions['expiresIn'],
    header: { kid: currentKey.kid, alg: 'HS256' },
  });
};

// --------------- JWT Verification ---------------
export const verifyAccessToken = (token: string, env?: Env) => {
  // Try to read kid from header first
  const decodedHeader = jwt.decode(token, { complete: true }) as { header?: { kid?: string } } | null;
  const kid = decodedHeader?.header?.kid;
  let keys: JwtKey[] = [];
  let resolvedEnv: Env | undefined;
  try {
    resolvedEnv = env || getEnv();
    if (resolvedEnv) {
      keys = getJwtKeys(resolvedEnv);
    }
  } catch (e) {
    // ignore
  }
  const { issuer, audience } = getJwtClaimOptions(resolvedEnv);
  if (kid) {
    const key = findKeyByKid(keys, kid);
    return jwt.verify(token, key.secret, {
      clockTolerance: 30,
      issuer,
      audience,
    }) as { userId: string; role: string; jti?: string; sub?: string; impersonator?: string };
  }
  // Fallback to legacy secret
  return jwt.verify(token, ACCESS_SECRET, {
    clockTolerance: 30,
    issuer,
    audience,
  }) as { userId: string; role: string; jti?: string; sub?: string; impersonator?: string };
};

export const verifyRefreshToken = (token: string, env?: Env) => {
  const decodedHeader = jwt.decode(token, { complete: true }) as { header?: { kid?: string } } | null;
  const kid = decodedHeader?.header?.kid;
  let keys: JwtKey[] = [];
  try {
    const resolvedEnv = env ?? getEnv();
    keys = getJwtKeys(resolvedEnv);
  } catch (e) {
    // ignore
  }
  if (kid) {
    const key = findKeyByKid(keys, kid);
    return jwt.verify(token, key.secret, { clockTolerance: 30 }) as { userId: string };
  }
  return jwt.verify(token, REFRESH_SECRET, { clockTolerance: 30 }) as { userId: string };
};
