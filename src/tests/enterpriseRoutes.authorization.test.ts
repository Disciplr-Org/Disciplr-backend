import express from 'express'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { jest } from '@jest/globals'
import { db } from '../db/knex.js'
import enterpriseRoutes from '../routes/enterpriseRoutes.js'
import { errorHandler } from '../middleware/errorHandler.js'
import { bootstrapApp } from '../app-bootstrap.js'
import { UserRole } from '../types/user.js'

const JWT_SECRET = process.env.JWT_SECRET ?? 'change-me-in-production'

function buildApp() {
  const app = express()
  app.use(enterpriseRoutes)
  app.use(errorHandler)
  return app
}

function nonEnterpriseToken() {
  return jwt.sign(
    { userId: 'user-1', role: UserRole.USER, isEnterprise: false },
    JWT_SECRET,
    { expiresIn: '1h' },
  )
}

function enterpriseTokenWithoutId() {
  return jwt.sign(
    { userId: 'user-1', role: UserRole.USER, isEnterprise: true },
    JWT_SECRET,
    { expiresIn: '1h' },
  )
}

function enterpriseToken(enterpriseId: string) {
  return jwt.sign(
    { userId: 'user-1', role: UserRole.USER, isEnterprise: true, enterpriseId },
    JWT_SECRET,
    { expiresIn: '1h' },
  )
}

describe('enterprise vault routes authorization', () => {
  const protectedPaths = [
    '/vaults/vault-123',
    '/vaults/vault-123/milestones',
  ]

  afterEach(() => {
    jest.restoreAllMocks()
  })

  test.each(protectedPaths)('rejects unauthenticated requests to %s', async (path) => {
    const response = await request(buildApp()).get(path)

    expect(response.status).toBe(401)
  })

  test.each(protectedPaths)('rejects non-enterprise users from %s', async (path) => {
    const response = await request(buildApp())
      .get(path)
      .set('Authorization', `Bearer ${nonEnterpriseToken()}`)

    expect(response.status).toBe(403)
    expect(response.body.error).toBe('Forbidden')
  })

  test.each(protectedPaths)('rejects enterprise users without an enterprise ID from %s', async (path) => {
    const response = await request(buildApp())
      .get(path)
      .set('Authorization', `Bearer ${enterpriseTokenWithoutId()}`)

    expect(response.status).toBe(403)
    expect(response.body.message).toBe('Enterprise configuration missing in auth context.')
  })

  test('returns 404 when enterprise A reads enterprise B vault', async () => {
    const vaultQuery = {
      where: jest.fn().mockReturnThis(),
      whereNull: jest.fn().mockReturnThis(),
      first: jest.fn().mockImplementation(() => {
        const filter = vaultQuery.where.mock.calls[0]?.[0]
        if (filter?.id === 'vault-b' && filter?.organization_id === 'ent-b') {
          return Promise.resolve({ id: 'vault-b', organization_id: 'ent-b', deleted_at: null })
        }
        return Promise.resolve(undefined)
      }),
    }
    jest.spyOn((db as any), 'queryBuilder').mockReturnValue(vaultQuery)

    const response = await request(buildApp())
      .get('/vaults/vault-b')
      .set('Authorization', `Bearer ${enterpriseToken('ent-a')}`)

    expect(response.status).toBe(404)
    expect(vaultQuery.where).toHaveBeenCalledWith({ id: 'vault-b', organization_id: 'ent-a' })
    expect(vaultQuery.whereNull).toHaveBeenCalledWith('deleted_at')
  })

  test('returns 404 when reading a soft-deleted vault', async () => {
    const vaultQuery = {
      where: jest.fn().mockReturnThis(),
      whereNull: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue(undefined),
    }
    jest.spyOn((db as any), 'queryBuilder').mockReturnValue(vaultQuery)

    const response = await request(buildApp())
      .get('/vaults/vault-deleted')
      .set('Authorization', `Bearer ${enterpriseToken('ent-a')}`)

    expect(response.status).toBe(404)
    expect(vaultQuery.whereNull).toHaveBeenCalledWith('deleted_at')
  })

  test('bootstrapped app answers GET /api/v1/enterprise/vaults/x with 401 without a token', async () => {
    const { app } = bootstrapApp()
    const response = await request(app).get('/api/v1/enterprise/vaults/x')

    expect(response.status).toBe(401)
  })
})
