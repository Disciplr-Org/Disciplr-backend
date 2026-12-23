import { jest } from '@jest/globals'
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'
import { UserRole } from '../types/user.js'

jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticate: (req: Request, _res: Response, next: NextFunction) => {
    req.user = { userId: 'user-1', role: UserRole.USER }
    next()
  },
}))

const { adminVaultReplayRouter } = await import('../routes/adminWebhooks.js')

describe('admin vault replay authorization', () => {
  it('rejects authenticated non-admin users', async () => {
    const app = express()
    app.use(express.json())
    app.use('/api/admin/vaults', adminVaultReplayRouter)

    const response = await request(app)
      .post('/api/admin/vaults/vault-1/replay-events')

    expect(response.status).toBe(403)
  })
})
