import type { Prisma } from '@prisma/client'
import { getEnv } from '../config/env.js'
import { getPrisma } from '../lib/prismaScope.js'
import { hashPassword, comparePassword, generateAccessToken, generateRefreshToken, verifyRefreshToken, hashToken } from '../lib/auth-utils.js'
import { createAuditLog } from '../lib/audit-logs.js'
import { RegisterInput, LoginInput } from '../lib/validation.js'
import { UserRole } from '../types/user.js'
import { randomUUID } from 'node:crypto'
import { AppError, ErrorCode } from '../middleware/errorHandler.js'
import { recordSession, revokeAllUserSessions } from './session.js'
import { getStepUpStore, STEP_UP_SESSION_PREFIX } from './stepUpStore.js'
import { verifyAssertion, verifyRegistrationAttestation } from './webauthn.js'

const STEP_UP_TTL_SECONDS = 5 * 60
const WEB_AUTHN_REGISTRATION_ACTION = 'webauthn-register'
const WEB_AUTHN_REGISTRATION_PREFIX = 'reg_'
const BREACHED_PASSWORDS_ENV = 'AUTH_BREACHED_PASSWORDS'
const BREACHED_PASSWORDS_ENABLED_ENV = 'AUTH_BREACHED_PASSWORDS_ENABLED'

/**
 * Dummy hash used for timing equalisation when the user is not found.
 * This prevents timing attacks that distinguish between "user exists with wrong
 * password" and "user does not exist".
 */
const DUMMY_PASSWORD_HASH = '$2b$10$X7DWJd1Pr.xO0Q8yq0Z.2.f2P0Y0Zq3Q0Z.2.f2P0Y0Zq3Q0Z.2.f'

const parseBooleanEnv = (value?: string): boolean => {
    if (!value) return false
    return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase())
}

const getBreachedPasswordSet = (): Set<string> => {
    const rawValue = process.env[BREACHED_PASSWORDS_ENV] ?? ''
    return new Set(rawValue.split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean))
}

const isBreachedPasswordCheckEnabled = (): boolean => {
    if (parseBooleanEnv(process.env[BREACHED_PASSWORDS_ENABLED_ENV])) return true
    if (process.env[BREACHED_PASSWORDS_ENABLED_ENV] === undefined) {
        return Boolean(process.env[BREACHED_PASSWORDS_ENV])
    }
    return false
}

export class AuthService {
    private static async emitSecurityAudit(action: string, targetType: string, targetId: string, metadata: Record<string, unknown>, actorUserId = 'system') {
        try {
            await createAuditLog({
                actor_user_id: actorUserId,
                action,
                target_type: targetType,
                target_id: targetId,
                metadata,
            })
        } catch {
            // Security audit failures should never block the authentication flow.
        }
    }

    private static async ensurePasswordIsAllowed(password: string, context: { userId?: string; email?: string }) {
        if (!isBreachedPasswordCheckEnabled()) {
            return
        }

        const normalizedPassword = password.trim().toLowerCase()
        if (!normalizedPassword) {
            return
        }

        const breachedPasswords = getBreachedPasswordSet()
        if (!breachedPasswords.has(normalizedPassword)) {
            return
        }

        const actorUserId = context.userId ?? 'system'
        const targetId = context.userId ?? context.email ?? 'unknown'
        await this.emitSecurityAudit('auth.password_rejected', 'user', targetId, {
            reason: 'breached_password',
            email: context.email,
        }, actorUserId)

        throw new Error('Password rejected')
    }

    private static async revokeRefreshTokenFamily(userId: string, token: string, familyId?: string | null, tx?: Prisma.TransactionClient) {
        const tokenHash = hashToken(token)
        const client = tx ?? getPrisma()
        const now = new Date()

        if (familyId) {
            await client.refreshToken.updateMany({
                where: { familyId, revokedAt: null },
                data: { revokedAt: now },
            })
        } else {
            await client.refreshToken.updateMany({
                where: { token: tokenHash, revokedAt: null },
                data: { revokedAt: now },
            })
        }

        await this.emitSecurityAudit('auth.refresh_token_reuse_detected', 'refresh_token', userId, {
            reason: 'refresh_token_reuse',
            tokenFingerprint: tokenHash.slice(0, 12),
            ...(familyId ? { familyId } : {}),
        }, userId)
    }

    static async register(input: RegisterInput) {
        try {
            await this.ensurePasswordIsAllowed(input.password, { email: input.email })
            const hashedPassword = await hashPassword(input.password)
            const user = await getPrisma().user.create({
                data: {
                    email: input.email,
                    passwordHash: hashedPassword,
                    role: input.role || UserRole.USER,
                },
            })

            return { id: user.id, email: user.email, role: user.role }
        } catch (error: unknown) {
            if (error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'P2002') {
                throw new Error('Email already in use')
            }
            throw error
        }
    }

    static async changePassword(
        userId: string,
        currentPassword: string,
        newPassword: string,
        options: { keepJti?: string } = {},
    ) {
        if (currentPassword === newPassword) {
            throw AppError.badRequest('New password must be different from current password')
        }

        const prisma = getPrisma()
        const user = await prisma.user.findUnique({ where: { id: userId } })
        if (!user) {
            throw AppError.unauthorized('Invalid current password')
        }

        const hashToCheck = user.passwordHash ?? DUMMY_PASSWORD_HASH
        const isCurrentValid = await comparePassword(currentPassword, hashToCheck)
        if (!isCurrentValid) {
            throw AppError.unauthorized('Invalid current password')
        }

        await this.ensurePasswordIsAllowed(newPassword, { userId, email: user.email })
        const hashedPassword = await hashPassword(newPassword)
        const now = new Date()

        const updatedUser = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
            const updated = await tx.user.update({
                where: { id: userId },
                data: { passwordHash: hashedPassword },
            })

            await tx.refreshToken.updateMany({
                where: { userId, revokedAt: null },
                data: { revokedAt: now },
            })

            if (options.keepJti) {
                await tx.$executeRaw`
                    UPDATE "sessions"
                    SET "revoked_at" = ${now}
                    WHERE "user_id" = ${userId}
                      AND "revoked_at" IS NULL
                      AND "jti" <> ${options.keepJti}
                `
            } else {
                await tx.$executeRaw`
                    UPDATE "sessions"
                    SET "revoked_at" = ${now}
                    WHERE "user_id" = ${userId}
                      AND "revoked_at" IS NULL
                `
            }

            return updated
        })

        await this.emitSecurityAudit('auth.password_changed', 'user', userId, {
            keptCurrentSession: Boolean(options.keepJti),
        }, userId)

        return { id: updatedUser.id, email: updatedUser.email, role: updatedUser.role }
    }

    static async login(input: LoginInput) {
        const prisma = getPrisma()
        const user = await prisma.user.findUnique({ where: { email: input.email } })
        
        // Timing equalisation: run bcrypt even if user not found, using a dummy hash.
        // This prevents timing attacks that reveal whether an email exists in the system.
        const hashToCheck = user?.passwordHash ?? DUMMY_PASSWORD_HASH
        const isValid = await comparePassword(input.password, hashToCheck)
        
        if (!user) {
            // Audit the failed login attempt
            await this.emitSecurityAudit('auth.login_failed', 'user', input.email, {
                reason: 'user_not_found',
                email: input.email,
            })
            throw new Error('Invalid credentials')
        }

        // Soft-deleted or non-active accounts are never allowed to authenticate,
        // regardless of password correctness — fail closed.
        const isActive = typeof user.status !== 'string' || user.status === 'ACTIVE'
        if (user.deletedAt || !isActive) {
            await this.emitSecurityAudit('auth.login_failed', 'user', user.id, {
                reason: 'account_inactive',
                email: input.email,
            }, user.id)
            throw new Error('Invalid credentials')
        }

        if (!isValid) {
            await this.emitSecurityAudit('auth.login_failed', 'user', user.id, {
                reason: 'wrong_password',
                email: input.email,
            }, user.id)
            throw new Error('Invalid credentials')
        }

        const jti = randomUUID()
        const sessionId = randomUUID()
        const lastLoginAt = new Date()
        const env = getEnv()
        const accessToken = generateAccessToken({ userId: user.id, role: user.role, jti }, env)
        const refreshTokenValue = generateRefreshToken({ userId: user.id }, env)
        const accessExpiresAt = new Date(Date.now() + 15 * 60 * 1000) // 15 minutes
        const tokenHash = hashToken(refreshTokenValue)

        const loggedInUser = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
            const updatedUser = await tx.user.update({
                where: { id: user.id },
                data: { lastLoginAt },
            })

            await tx.$executeRaw`
                INSERT INTO "sessions" ("id", "user_id", "jti", "expires_at")
                VALUES (${sessionId}, ${user.id}, ${jti}, ${accessExpiresAt})
            `

            const familyId = randomUUID()
            await tx.refreshToken.create({
                data: {
                    token: tokenHash,
                    userId: user.id,
                    familyId,
                    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days
                },
            })

            return updatedUser
        })

        // Audit successful login
        await this.emitSecurityAudit('auth.login_success', 'user', user.id, {
            email: input.email,
        }, user.id)

        return {
            user: { id: loggedInUser.id, email: loggedInUser.email, role: loggedInUser.role },
            accessToken,
            refreshToken: refreshTokenValue,
        }
    }

    static async refresh(token: string) {
        try {
            verifyRefreshToken(token, getEnv())
        } catch {
            throw new AppError(401, ErrorCode.UNAUTHORIZED, 'Invalid refresh token')
        }

        const tokenHash = hashToken(token)
        const prisma = getPrisma()

        try {
            return await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
                const now = new Date()

                // Atomic compare-and-set: revoke the token only if it is currently valid and unrevoked
                const updateResult = await tx.refreshToken.updateMany({
                    where: {
                        token: tokenHash,
                        revokedAt: null,
                        expiresAt: { gt: now },
                    },
                    data: {
                        revokedAt: now,
                    },
                })

                if (updateResult.count === 0) {
                    // Lost race, already used, or expired.
                    const existingToken = await prisma.refreshToken.findUnique({
                        where: { token: tokenHash },
                        include: { user: true },
                    })

                    if (existingToken) {
                        // Lost race, reuse, or expired: revoke this family plus emit security audit
                        await this.revokeRefreshTokenFamily(
                            existingToken.userId,
                            token,
                            existingToken.familyId,
                        )
                    }

                    throw new AppError(401, ErrorCode.UNAUTHORIZED, 'Invalid refresh token')
                }

                // CAS succeeded! Fetch the rotated token details
                const storedToken = await tx.refreshToken.findUnique({
                    where: { token: tokenHash },
                    include: { user: true },
                })

                if (!storedToken || !storedToken.user) {
                    throw new AppError(401, ErrorCode.UNAUTHORIZED, 'Invalid refresh token')
                }

                const familyId = storedToken.familyId ?? randomUUID()
                const jti = randomUUID()
                const env = getEnv()
                const newAccessToken = generateAccessToken(
                    { userId: storedToken.user.id, role: storedToken.user.role, jti },
                    env,
                )
                const newRefreshTokenValue = generateRefreshToken({ userId: storedToken.user.id, jti: randomUUID() }, env)
                const newTokenHash = hashToken(newRefreshTokenValue)

                // 1. Record session for new access token
                const accessExpiresAt = new Date(Date.now() + 15 * 60 * 1000)
                await recordSession(storedToken.user.id, jti, accessExpiresAt)

                // 2. Create the successor refresh token in the same family
                const newToken = await tx.refreshToken.create({
                    data: {
                        token: newTokenHash,
                        userId: storedToken.user.id,
                        familyId,
                        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
                    },
                })

                // 3. Link rotated token to successor via replacedById
                await tx.refreshToken.update({
                    where: { id: storedToken.id },
                    data: { replacedById: newToken.id },
                })

                return {
                    accessToken: newAccessToken,
                    refreshToken: newRefreshTokenValue,
                }
            })
        } catch (error) {
            if (error instanceof AppError) {
                throw error
            }
            // Infrastructure or database failure rethrown as 503 Service Unavailable
            throw new AppError(503, ErrorCode.INTERNAL_ERROR, 'Database operation failed')
        }
    }

    static async logout(token: string) {
        const tokenHash = hashToken(token)
        const prisma = getPrisma()
        const existingToken = await prisma.refreshToken.findUnique({
            where: { token: tokenHash },
        })

        const now = new Date()
        if (existingToken?.familyId) {
            // Revoke the token's whole family
            await prisma.refreshToken.updateMany({
                where: { familyId: existingToken.familyId, revokedAt: null },
                data: { revokedAt: now },
            })
        } else {
            await prisma.refreshToken.updateMany({
                where: { token: tokenHash, revokedAt: null },
                data: { revokedAt: now },
            })
        }
    }

    /**
     * Revoke ALL refresh tokens AND sessions for a user.
     * Used by the /logout-all endpoint.
     */
    static async logoutAll(userId: string) {
        // 1. Revoke all refresh tokens for this user
        await getPrisma().refreshToken.updateMany({
            where: { userId, revokedAt: null },
            data: { revokedAt: new Date() },
        })

        // 2. Revoke all access token sessions
        await revokeAllUserSessions(userId)
    }

    static async issueStepUpChallenge(userId: string, action?: string) {
        const nonce = randomUUID()
        const expiresAt = new Date(Date.now() + STEP_UP_TTL_SECONDS * 1000)
        await getStepUpStore().issue(nonce, userId, expiresAt, action)

        return {
            nonce,
            expiresAt: expiresAt.getTime(),
            ttlSeconds: STEP_UP_TTL_SECONDS,
            challenge: 'webauthn-step-up',
        }
    }

    static async recordStepUpAssertion(nonce: string, userId: string) {
        return (await getStepUpStore().consume(nonce, { userId })) !== null
    }

    /**
     * Mint a single-use step-up session bound to a user and (optionally) an action.
     * Session ids carry a prefix so a raw challenge nonce can never be replayed as
     * a step-up session.
     */
    static async issueStepUpSession(userId: string, action?: string) {
        const sessionId = `${STEP_UP_SESSION_PREFIX}${randomUUID()}`
        const expiresAt = new Date(Date.now() + STEP_UP_TTL_SECONDS * 1000)
        await getStepUpStore().issue(sessionId, userId, expiresAt, action)

        return {
            sessionId,
            expiresAt: expiresAt.getTime(),
            ttlSeconds: STEP_UP_TTL_SECONDS,
        }
    }

    static async validateStepUpSession(sessionId: string, maxAgeSeconds = STEP_UP_TTL_SECONDS, action?: string) {
        if (!sessionId || !sessionId.startsWith(STEP_UP_SESSION_PREFIX)) {
            return null
        }
        const entry = await getStepUpStore().consume(sessionId, {
            maxRemainingAgeMs: maxAgeSeconds * 1000,
            action,
        })
        return entry ? { userId: entry.userId, sessionId } : null
    }

    static async getWebAuthnCredential(credentialId: string) {
        const rows = await getPrisma().$queryRaw<
            { user_id: string; credential_id: string; public_key: string; counter: number }[]
        >`
            SELECT "user_id", "credential_id", "public_key", "counter"
            FROM "webauthn_credentials"
            WHERE "credential_id" = ${credentialId}
            LIMIT 1
        `

        const row = rows[0]
        if (!row) return null

        return {
            userId: row.user_id,
            credentialId: row.credential_id ?? credentialId,
            publicKey: row.public_key,
            counter: Number(row.counter),
        }
    }

    static async verifyStepUpAssertion(input: {
        nonce: string
        userId: string
        credentialId: string
        clientDataJSON: string
        authenticatorData: string
        signature: string
    }): Promise<{ stepUpSessionId: string | null }> {
        try {
            const { nonce, userId, credentialId, clientDataJSON, authenticatorData, signature } = input
            if (!nonce || !userId || !credentialId || !clientDataJSON || !authenticatorData || !signature) {
                return { stepUpSessionId: null }
            }

            // Challenge and session ids live in separate namespaces.
            if (
                nonce.startsWith(STEP_UP_SESSION_PREFIX) ||
                nonce.startsWith(WEB_AUTHN_REGISTRATION_PREFIX)
            ) {
                return { stepUpSessionId: null }
            }

            const credential = await AuthService.getWebAuthnCredential(credentialId)
            if (!credential || credential.userId !== userId) {
                return { stepUpSessionId: null }
            }

            const verified = verifyAssertion({
                publicKey: credential.publicKey,
                authenticatorData,
                clientDataJSON,
                signature,
                expectedNonce: nonce,
                expectedType: 'webauthn.get',
            })

            // Consume the one-time challenge and recover its action binding.
            const challenge = await getStepUpStore().consume(nonce, { userId })
            if (!challenge) {
                return { stepUpSessionId: null }
            }

            // Reject counter regressions through the existing credential logic.
            await AuthService.verifyWebAuthnAssertion(credentialId, verified.authenticatorData.signCount)

            const session = await AuthService.issueStepUpSession(userId, challenge.action)
            return { stepUpSessionId: session.sessionId }
        } catch {
            return { stepUpSessionId: null }
        }
    }

    static async issueWebAuthnRegistrationChallenge(userId: string) {
        const nonce = `${WEB_AUTHN_REGISTRATION_PREFIX}${randomUUID()}`
        const expiresAt = new Date(Date.now() + STEP_UP_TTL_SECONDS * 1000)
        await getStepUpStore().issue(nonce, userId, expiresAt, WEB_AUTHN_REGISTRATION_ACTION)

        return {
            nonce,
            challenge: nonce,
            expiresAt: expiresAt.getTime(),
            ttlSeconds: STEP_UP_TTL_SECONDS,
        }
    }

    static async verifyWebAuthnRegistration(input: {
        nonce: string
        userId: string
        credentialId?: string
        clientDataJSON: string
        attestationObject: string
    }): Promise<{ registered: boolean; credentialId: string | null }> {
        try {
            const { nonce, userId, credentialId, clientDataJSON, attestationObject } = input
            if (!nonce || !userId || !clientDataJSON || !attestationObject) {
                return { registered: false, credentialId: null }
            }
            if (!nonce.startsWith(WEB_AUTHN_REGISTRATION_PREFIX)) {
                return { registered: false, credentialId: null }
            }

            const verified = verifyRegistrationAttestation({
                clientDataJSON,
                attestationObject,
                expectedNonce: nonce,
                ...(credentialId ? { credentialId } : {}),
            })

            const challenge = await getStepUpStore().consume(nonce, {
                userId,
                action: WEB_AUTHN_REGISTRATION_ACTION,
            })
            if (!challenge) {
                return { registered: false, credentialId: null }
            }

            await AuthService.registerWebAuthnCredential(userId, verified.credentialId, verified.publicKey)
            return { registered: true, credentialId: verified.credentialId }
        } catch {
            return { registered: false, credentialId: null }
        }
    }

    static async registerWebAuthnCredential(userId: string, credentialId: string, publicKey: string) {
        // The unique credential_id index is the synchronization point. An
        // existence check followed by INSERT races under concurrent requests.
        const inserted = await getPrisma().$executeRaw`
            INSERT INTO "webauthn_credentials" ("user_id", "credential_id", "public_key", "counter")
            VALUES (${userId}, ${credentialId}, ${publicKey}, 0)
            ON CONFLICT ("credential_id") DO NOTHING
        `

        if (inserted === 0) throw new Error('Credential already registered')

        return { userId, credentialId, publicKey }
    }

    static async verifyWebAuthnAssertion(credentialId: string, newCounter: number) {
        const rows = await getPrisma().$queryRaw<{ counter: number }[]>`
            SELECT "counter" FROM "webauthn_credentials"
            WHERE "credential_id" = ${credentialId}
            LIMIT 1
        `

        if (rows.length === 0) {
            throw new Error('Credential not found')
        }

        const storedCounter = rows[0].counter

        if (newCounter <= storedCounter) {
            throw new Error('Counter regression detected: possible cloned authenticator')
        }

        await getPrisma().$executeRaw`
            UPDATE "webauthn_credentials"
            SET "counter" = ${newCounter}, "last_used_at" = CURRENT_TIMESTAMP
            WHERE "credential_id" = ${credentialId}
        `

        return { credentialId, counter: newCounter }
    }
}
