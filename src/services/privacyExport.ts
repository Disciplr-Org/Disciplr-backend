import { prisma } from '../lib/prisma.js'
import db from '../db/index.js'
import { getUserPreferences } from './userNotificationPreferences.service.js'

export const PRIVACY_EXPORT_SECTION_LIMIT = 1000

const QUERY_LIMIT = PRIVACY_EXPORT_SECTION_LIMIT + 1

type RawRow = Record<string, unknown>

// Trust boundary: generated Prisma delegates vary across schema builds and test mocks.
interface PrismaExportClient {
  user?: { findUnique?: (args: Record<string, unknown>) => Promise<{ email?: string | null } | null> }
  vault?: { findMany?: (args: Record<string, unknown>) => Promise<RawRow[]> }
  notification?: { findMany?: (args: Record<string, unknown>) => Promise<RawRow[]> }
}

interface CappedSection<T> {
  rows: T[]
  truncated: boolean
}

export interface PrivacyExportData {
  vaults: RawRow[]
  notifications: RawRow[]
  notificationPreferences: {
    user: unknown
    organizations: RawRow[]
  }
  memberships: RawRow[]
  invitations: RawRow[]
  apiKeys: RawRow[]
  sessions: RawRow[]
  auditEvents: RawRow[]
  truncated: boolean
  truncatedSections: string[]
}

function capRows<T>(rows: T[]): CappedSection<T> {
  const list = Array.isArray(rows) ? rows : []
  if (list.length > PRIVACY_EXPORT_SECTION_LIMIT) {
    return {
      rows: list.slice(0, PRIVACY_EXPORT_SECTION_LIMIT),
      truncated: true,
    }
  }
  return { rows: list, truncated: false }
}

function pickValue(row: RawRow, camelKey: string, snakeKey: string): unknown {
  if (row[camelKey] !== undefined) return row[camelKey]
  if (row[snakeKey] !== undefined) return row[snakeKey]
  return null
}

function sanitizeApiKey(row: RawRow): RawRow {
  return {
    id: row.id,
    label: row.label,
    scopes: row.scopes,
    createdAt: pickValue(row, 'createdAt', 'created_at'),
    lastUsedAt: pickValue(row, 'lastUsedAt', 'last_used_at'),
    expiresAt: pickValue(row, 'expiresAt', 'expires_at'),
  }
}

function sanitizeSession(row: RawRow): RawRow {
  return {
    id: row.id,
    createdAt: pickValue(row, 'createdAt', 'created_at'),
    expiresAt: pickValue(row, 'expiresAt', 'expires_at'),
    revokedAt: pickValue(row, 'revokedAt', 'revoked_at'),
  }
}

function sanitizeInvitation(row: RawRow): RawRow {
  return {
    id: row.id,
    orgId: pickValue(row, 'orgId', 'org_id'),
    role: row.role ?? null,
    expiresAt: pickValue(row, 'expiresAt', 'expires_at'),
    acceptedAt: pickValue(row, 'acceptedAt', 'accepted_at'),
    revokedAt: pickValue(row, 'revokedAt', 'revoked_at'),
    createdAt: pickValue(row, 'createdAt', 'created_at'),
  }
}

function sanitizeMembership(row: RawRow): RawRow {
  return {
    id: row.id,
    userId: pickValue(row, 'userId', 'user_id'),
    organizationId: pickValue(row, 'organizationId', 'organization_id'),
    teamId: pickValue(row, 'teamId', 'team_id'),
    role: row.role ?? null,
    createdAt: pickValue(row, 'createdAt', 'created_at'),
  }
}

async function resolveUserEmail(userId: string): Promise<string | null> {
  try {
    // Trust boundary: prisma client delegate may be partially mocked in tests.
    const prismaClient = prisma as unknown as PrismaExportClient
    if (prismaClient?.user?.findUnique) {
      const user = await prismaClient.user.findUnique({
        where: { id: userId },
        select: { email: true },
      })
      if (user?.email) {
        return String(user.email)
      }
    }
  } catch {
    // Fall through to the raw database lookup below.
  }

  try {
    const row = await db('users')
      .where({ id: userId })
      .select('email')
      .first()
    if (row?.email) {
      return String(row.email)
    }
  } catch {
    // Email lookup is best-effort; invitations cannot be matched without it.
  }

  return null
}

async function fetchVaults(userId: string): Promise<RawRow[]> {
  // Trust boundary: prisma client delegate may be partially mocked in tests.
  const prismaClient = prisma as unknown as PrismaExportClient
  if (!prismaClient?.vault?.findMany) return []
  const rows = await prismaClient.vault.findMany({
    where: { creatorId: userId },
    select: {
      id: true,
      creatorId: true,
      amount: true,
      startDate: true,
      endDate: true,
      verifier: true,
      successDestination: true,
      failureDestination: true,
      status: true,
      createdAt: true,
      updatedAt: true,
      deletedAt: true,
      creator: {
        select: { id: true },
      },
    },
    orderBy: { createdAt: 'desc' },
    take: QUERY_LIMIT,
  })
  return Array.isArray(rows) ? rows : []
}

async function fetchNotifications(userId: string): Promise<RawRow[]> {
  // Trust boundary: prisma client delegate may be partially mocked in tests.
  const prismaClient = prisma as unknown as PrismaExportClient
  if (!prismaClient?.notification?.findMany) return []
  const rows = await prismaClient.notification.findMany({
    where: { userId },
    select: {
      id: true,
      userId: true,
      type: true,
      title: true,
      message: true,
      data: true,
      readAt: true,
      archivedAt: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'desc' },
    take: QUERY_LIMIT,
  })
  return Array.isArray(rows) ? rows : []
}

async function fetchMemberships(userId: string): Promise<RawRow[]> {
  const rows = await db('memberships')
    .where({ user_id: userId })
    .select('id', 'user_id', 'organization_id', 'team_id', 'role', 'created_at')
    .orderBy('created_at', 'desc')
    .limit(QUERY_LIMIT)
  return Array.isArray(rows) ? rows : []
}

async function fetchInvitations(userId: string): Promise<RawRow[]> {
  const email = await resolveUserEmail(userId)
  if (!email) return []

  const rows = await db('org_invitations')
    .where({ email })
    .select('id', 'org_id', 'role', 'expires_at', 'accepted_at', 'revoked_at', 'created_at')
    .orderBy('created_at', 'desc')
    .limit(QUERY_LIMIT)
  return Array.isArray(rows) ? rows : []
}

async function fetchApiKeys(userId: string): Promise<RawRow[]> {
  const rows = await db('api_keys')
    .where({ user_id: userId })
    .select('id', 'label', 'scopes', 'created_at', 'last_used_at', 'expires_at')
    .orderBy('created_at', 'desc')
    .limit(QUERY_LIMIT)
  return Array.isArray(rows) ? rows : []
}

async function fetchSessions(userId: string): Promise<RawRow[]> {
  const rows = await db('sessions')
    .where({ user_id: userId })
    .select('id', 'created_at', 'expires_at', 'revoked_at')
    .orderBy('created_at', 'desc')
    .limit(QUERY_LIMIT)
  return Array.isArray(rows) ? rows : []
}

async function fetchAuditEvents(userId: string): Promise<RawRow[]> {
  const rows = await db('audit_logs')
    .where({ actor_user_id: userId })
    .select(
      'id',
      'actor_user_id',
      'organization_id',
      'action',
      'target_type',
      'target_id',
      'metadata',
      'created_at',
    )
    .orderBy('created_at', 'desc')
    .limit(QUERY_LIMIT)
  return Array.isArray(rows) ? rows : []
}

function orgIdsFromMemberships(rows: RawRow[]): string[] {
  const ids = new Set<string>()
  for (const row of rows) {
    const orgId = pickValue(row, 'organizationId', 'organization_id')
    if (typeof orgId === 'string' && orgId.length > 0) {
      ids.add(orgId)
    }
  }
  return Array.from(ids)
}

async function fetchOrgNotificationPreferences(orgIds: string[]): Promise<RawRow[]> {
  if (orgIds.length === 0) return []

  const rows = await db('org_notification_preferences')
    .whereIn('organization_id', orgIds)
    .select('id', 'organization_id', 'category', 'channel', 'enabled', 'created_at', 'updated_at')
    .limit(QUERY_LIMIT)
  return Array.isArray(rows) ? rows : []
}

export async function collectPersonalData(userId: string): Promise<PrivacyExportData> {
  const membershipsPromise = fetchMemberships(userId)
  const userPreferencesPromise = getUserPreferences(userId)
  const orgPreferencesPromise = membershipsPromise.then((rows) =>
    fetchOrgNotificationPreferences(orgIdsFromMemberships(rows)),
  )

  const [
    vaultRows,
    notificationRows,
    membershipRows,
    invitationRows,
    apiKeyRows,
    sessionRows,
    auditRows,
    userPreferences,
    orgPreferenceRows,
  ] = await Promise.all([
    fetchVaults(userId),
    fetchNotifications(userId),
    membershipsPromise,
    fetchInvitations(userId),
    fetchApiKeys(userId),
    fetchSessions(userId),
    fetchAuditEvents(userId),
    userPreferencesPromise,
    orgPreferencesPromise,
  ])

  const vaults = capRows<RawRow>(vaultRows)
  const notifications = capRows<RawRow>(notificationRows)
  const memberships = capRows<RawRow>(membershipRows.map(sanitizeMembership))
  const invitations = capRows<RawRow>(invitationRows.map(sanitizeInvitation))
  const apiKeys = capRows<RawRow>(apiKeyRows.map(sanitizeApiKey))
  const sessions = capRows<RawRow>(sessionRows.map(sanitizeSession))
  const auditEvents = capRows<RawRow>(auditRows)
  const orgPreferences = capRows<RawRow>(orgPreferenceRows)

  const truncatedSections: string[] = []
  if (vaults.truncated) truncatedSections.push('vaults')
  if (notifications.truncated) truncatedSections.push('notifications')
  if (orgPreferences.truncated) truncatedSections.push('notificationPreferences')
  if (memberships.truncated) truncatedSections.push('memberships')
  if (invitations.truncated) truncatedSections.push('invitations')
  if (apiKeys.truncated) truncatedSections.push('apiKeys')
  if (sessions.truncated) truncatedSections.push('sessions')
  if (auditEvents.truncated) truncatedSections.push('auditEvents')

  return {
    vaults: vaults.rows,
    notifications: notifications.rows,
    notificationPreferences: {
      user: userPreferences,
      organizations: orgPreferences.rows,
    },
    memberships: memberships.rows,
    invitations: invitations.rows,
    apiKeys: apiKeys.rows,
    sessions: sessions.rows,
    auditEvents: auditEvents.rows,
    truncated: truncatedSections.length > 0,
    truncatedSections,
  }
}
