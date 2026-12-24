import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals'

const originalRedisUrl = process.env.REDIS_URL

const loadPauseStore = async () => {
  jest.resetModules()
  return import('../services/pauseStore.js')
}

afterEach(() => {
  if (originalRedisUrl === undefined) {
    delete process.env.REDIS_URL
  } else {
    process.env.REDIS_URL = originalRedisUrl
  }
})

describe('pauseStore in-memory fallback', () => {
  beforeEach(() => {
    delete process.env.REDIS_URL
  })

  it('defaults to not paused', async () => {
    const pauseStore = await loadPauseStore()

    await expect(pauseStore.isPaused()).resolves.toBe(false)
  })

  it('pauseDelivery sets the flag', async () => {
    const pauseStore = await loadPauseStore()

    await pauseStore.pauseDelivery()

    await expect(pauseStore.isPaused()).resolves.toBe(true)
  })

  it('resumeDelivery clears the flag', async () => {
    const pauseStore = await loadPauseStore()
    await pauseStore.pauseDelivery()

    await pauseStore.resumeDelivery()

    await expect(pauseStore.isPaused()).resolves.toBe(false)
  })

  it('resetFallbackFlag resets the flag', async () => {
    const pauseStore = await loadPauseStore()
    await pauseStore.pauseDelivery()

    pauseStore.resetFallbackFlag()

    await expect(pauseStore.isPaused()).resolves.toBe(false)
  })
})

describe('pauseStore Redis-backed path', () => {
  beforeEach(() => {
    process.env.REDIS_URL = 'redis://pause-store-test'
  })

  it('uses the Redis key webhook_delivery:global_pause', async () => {
    const pauseStore = await loadPauseStore()
    const client = {
      get: jest.fn(async (_key: string) => 'paused'),
      set: jest.fn(async (_key: string, _value: string) => 'OK'),
      del: jest.fn(async (_key: string) => 1),
      quit: jest.fn(async () => 'OK'),
    }
    pauseStore.__setPauseStoreRedisClientForTests(client)

    await pauseStore.pauseDelivery()
    await expect(pauseStore.isPaused()).resolves.toBe(true)
    await pauseStore.resumeDelivery()

    expect(client.set).toHaveBeenCalledWith(
      'webhook_delivery:global_pause',
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    )
    expect(client.get).toHaveBeenCalledWith('webhook_delivery:global_pause')
    expect(client.del).toHaveBeenCalledWith('webhook_delivery:global_pause')
  })

  it('propagates a Redis get error from isPaused', async () => {
    const pauseStore = await loadPauseStore()
    const redisError = new Error('Redis unavailable')
    const client = {
      get: jest.fn(async (_key: string) => {
        throw redisError
      }),
      set: jest.fn(async (_key: string, _value: string) => 'OK'),
      del: jest.fn(async (_key: string) => 1),
      quit: jest.fn(async () => 'OK'),
    }
    pauseStore.__setPauseStoreRedisClientForTests(client)

    await expect(pauseStore.isPaused()).rejects.toBe(redisError)
    expect(client.get).toHaveBeenCalledWith('webhook_delivery:global_pause')
  })
})
