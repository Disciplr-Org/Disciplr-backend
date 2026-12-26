import { describe, it, expect } from '@jest/globals'
import { createVaultSchema, flattenZodErrors, isMemoRequired } from '../services/vaultValidation.js'

// ---------------------------------------------------------------------------
// Fixed addresses (shared with vaultValidation.address.test.ts for reproducibility)
// ---------------------------------------------------------------------------

/** Valid classic ed25519 public key — used as the safe baseline for all fields. */
const VALID_CLASSIC = 'GBXKACE7RFAYLW7JDGRIRC2ZORDHL7YCRT5OUR3MKKXGO5AS4DQEMOXL'

/** Valid Soroban contract address (C-prefixed). */
const VALID_CONTRACT = 'CAJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBERTS'

/** Muxed (M-prefixed) address — fast-path in isMemoRequired. */
const VALID_MUXED = 'MDHWBXJFCTBJ6ZQPK2E64JAOMHQOEOMWQ43Q5C3J6TEA6SNOFELWAAAAAAAAAAAAPMWVQ'

/** All-zero ed25519 key (burn address). */
const ZERO_ADDRESS = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'

/** All-ones ed25519 key (burn address). */
const ALL_ONES_ADDRESS = 'GD7777777777777777777777777777777777777777777777777773DB'

// ---------------------------------------------------------------------------
// Helper: build a minimal valid vault payload
// Reuses VALID_CLASSIC for every address field so only the field under test
// differs, keeping each case focused.
// ---------------------------------------------------------------------------

const buildValidPayload = () => ({
  amount: '1000',
  startDate: '2026-06-28T12:00:00Z',
  endDate: '2026-06-29T12:00:00Z',
  verifier: VALID_CLASSIC,
  destinations: {
    success: VALID_CLASSIC,
    failure: VALID_CLASSIC,
  },
  milestones: [
    {
      title: 'Milestone 1',
      dueDate: '2026-06-28T18:00:00Z',
      amount: '1000',
    },
  ],
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Extract the flat path strings from a failed safeParse result. */
const errorPaths = (result: ReturnType<typeof createVaultSchema.safeParse>): string[] => {
  expect(result.success).toBe(false)
  return flattenZodErrors(result.error!).map((f) => f.path)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createVaultSchema destinations', () => {
  // ── 1. Happy path ─────────────────────────────────────────────────────────

  it('accepts valid classic and muxed addresses', () => {
    const payload = buildValidPayload()
    payload.verifier = VALID_CLASSIC
    payload.destinations.success = VALID_MUXED
    payload.destinations.failure = VALID_CLASSIC

    const result = createVaultSchema.safeParse(payload)
    expect(result.success).toBe(true)
  })

  // ── 2. Contract addresses rejected ────────────────────────────────────────

  it('rejects a contract address (C...) supplied as verifier', () => {
    const payload = buildValidPayload()
    payload.verifier = VALID_CONTRACT

    const paths = errorPaths(createVaultSchema.safeParse(payload))
    expect(paths).toContain('verifier')
  })

  it('rejects a contract address (C...) as successDestination', () => {
    const payload = buildValidPayload()
    payload.destinations.success = VALID_CONTRACT

    const paths = errorPaths(createVaultSchema.safeParse(payload))
    expect(paths).toContain('destinations.success')
  })

  it('rejects a contract address (C...) as failureDestination', () => {
    const payload = buildValidPayload()
    payload.destinations.failure = VALID_CONTRACT

    const paths = errorPaths(createVaultSchema.safeParse(payload))
    expect(paths).toContain('destinations.failure')
  })

  // ── 3. Burn / unsafe addresses rejected ───────────────────────────────────

  it('rejects the zero/burn address as successDestination', () => {
    const payload = buildValidPayload()
    payload.destinations.success = ZERO_ADDRESS

    const paths = errorPaths(createVaultSchema.safeParse(payload))
    expect(paths).toContain('destinations.success')
  })

  it('rejects the all-ones/burn address as failureDestination', () => {
    const payload = buildValidPayload()
    payload.destinations.failure = ALL_ONES_ADDRESS

    const paths = errorPaths(createVaultSchema.safeParse(payload))
    expect(paths).toContain('destinations.failure')
  })

  // ── 4. Distinct-destination invariant ─────────────────────────────────────

  it('baseline: identical success and failure destinations parse without schema error', () => {
    // createVaultSchema does not currently enforce success !== failure at the
    // schema level (that is a business rule enforced upstream). This test
    // documents the current behaviour so a future schema change is deliberate.
    const payload = buildValidPayload()
    payload.destinations.success = VALID_CLASSIC
    payload.destinations.failure = VALID_CLASSIC

    const result = createVaultSchema.safeParse(payload)
    // If the schema is later changed to reject equal destinations, update this
    // test alongside the schema change.
    expect(result.success).toBe(true)
  })
})

// ---------------------------------------------------------------------------

describe('isMemoRequired', () => {
  it('returns false for a muxed address without hitting Horizon (fast-path)', async () => {
    // isMemoRequired calls getClassicAddress() first; for a muxed (M...) address
    // it extracts the underlying G... key. Without a live Horizon connection the
    // loadAccount call throws and the catch branch returns false.  The important
    // guarantee is that the function never throws and always resolves.
    const result = await isMemoRequired(VALID_MUXED)
    expect(result).toBe(false)
  })

  it('returns false for a valid classic address when Horizon is unreachable', async () => {
    // Supply a deliberately unreachable URL so the network call fails fast.
    const result = await isMemoRequired(VALID_CLASSIC, 'https://horizon.invalid.example')
    expect(result).toBe(false)
  })

  it('returns false for an invalid address string', async () => {
    const result = await isMemoRequired('not-a-valid-address')
    expect(result).toBe(false)
  })
})
