import { describe, expect, it } from '@jest/globals'
import { nativeToScVal } from '@stellar/stellar-sdk'
import { parseHorizonEvent } from '../services/eventParser.js'
import {
  createRawHorizonEvent,
  mockDeadlineExtendedEvent,
  createRawMilestoneDisputedEvent,
  createRawVaultDisputeResolvedEvent,
  createRawVaultDisputedEvent,
  createRawVerifiedReleasedEvent
} from './fixtures/horizonEvents.js'
import type {
  DeadlineExtendedEventPayload,
  MilestoneDisputedEventPayload,
  ValidationEventPayload,
  VaultEventPayload,
  VerifiedReleasedEventPayload,
} from '../types/horizonSync.js'

const VAULT_ID = '550e8400-e29b-41d4-a716-446655440100'

describe('eventParser deterministic routing and validation', () => {
  it('routes by topic and preserves deterministic Horizon metadata', () => {
    const rawEvent = createRawHorizonEvent(
      'vault_created',
      {
        vaultId: VAULT_ID,
        creator: 'GCREATORADDRESS',
        amount: '1000.0000000',
        startTimestamp: '2026-01-01T00:00:00.000Z',
        endTimestamp: '2026-02-01T00:00:00.000Z',
        successDestination: 'GSUCCESSDEST',
        failureDestination: 'GFAILUREDEST'
      },
      { id: 'txhashabc-7', txHash: 'txhashabc', ledger: 456 }
    )

    const result = parseHorizonEvent(rawEvent)

    expect(result.success).toBe(true)
    if (!result.success) return

    expect(result.event.eventId).toBe('txhashabc:7')
    expect(result.event.transactionHash).toBe('txhashabc')
    expect(result.event.eventIndex).toBe(7)
    expect(result.event.ledgerNumber).toBe(456)
    expect(result.event.eventType).toBe('vault_created')
    expect((result.event.payload as VaultEventPayload).vaultId).toBe(VAULT_ID)
  })

  it('maps contract slash topics onto the persisted vault_failed event type', () => {
    const rawEvent = createRawHorizonEvent(
      'vault_failed',
      {
        vaultId: VAULT_ID,
        status: 'failed'
      },
      { topic: ['vault_slashed'] }
    )

    const result = parseHorizonEvent(rawEvent)

    expect(result.success).toBe(true)
    if (!result.success) return

    expect(result.event.eventType).toBe('vault_failed')
    expect((result.event.payload as VaultEventPayload).status).toBe('failed')
  })

  it('accepts snake_case milestone validation payloads from contract events', () => {
    const rawEvent = createRawHorizonEvent('milestone_validated', {
      validation_id: 'validation-123',
      milestone_id: 'milestone-456',
      validator_address: 'GVALIDATORADDRESS',
      validation_result: 'approved',
      evidence_hash: 'hash-789',
      validated_at: '2026-03-01T12:00:00.000Z'
    })

    const result = parseHorizonEvent(rawEvent)

    expect(result.success).toBe(true)
    if (!result.success) return

    const payload = result.event.payload as ValidationEventPayload
    expect(result.event.eventType).toBe('milestone_validated')
    expect(payload.validationId).toBe('validation-123')
    expect(payload.milestoneId).toBe('milestone-456')
    expect(payload.validatorAddress).toBe('GVALIDATORADDRESS')
    expect(payload.validationResult).toBe('approved')
    expect(payload.evidenceHash).toBe('hash-789')
  })

  it('parses a deadline_extended event instead of skipping it as informational', () => {
    const payload = mockDeadlineExtendedEvent.payload as DeadlineExtendedEventPayload

    const rawEvent = createRawHorizonEvent(
      'deadline_extended',
      {
        vaultId: payload.vaultId,
        oldEndTimestamp: payload.oldEndTimestamp.toISOString(),
        newEndTimestamp: payload.newEndTimestamp.toISOString()
      },
      { topic: ['deadline_extended', payload.vaultId] }
    )

    const result = parseHorizonEvent(rawEvent)

    expect(result.success).toBe(true)
    if (!result.success) return

    expect(result.event.eventType).toBe('deadline_extended')
    const parsed = result.event.payload as DeadlineExtendedEventPayload
    expect(parsed.vaultId).toBe(payload.vaultId)
    expect(parsed.oldEndTimestamp.toISOString()).toBe(payload.oldEndTimestamp.toISOString())
    expect(parsed.newEndTimestamp.toISOString()).toBe(payload.newEndTimestamp.toISOString())
  })

  it('decodes the on-chain (old_end, new_end) u64 tuple and takes the vault id from the topic', () => {
    const oldEnd = 1_767_225_600n // 2026-01-01T00:00:00Z
    const newEnd = 1_769_904_000n // 2026-02-01T00:00:00Z
    const vaultId = '550e8400-e29b-41d4-a716-446655440200'

    const rawEvent = createRawHorizonEvent(
      'deadline_extended',
      {},
      {
        topic: ['deadline_extended', vaultId],
        value: { xdr: nativeToScVal([oldEnd, newEnd], { type: 'u64' }).toXdr('base64') }
      }
    )

    const result = parseHorizonEvent(rawEvent)

    expect(result.success).toBe(true)
    if (!result.success) return

    const parsed = result.event.payload as DeadlineExtendedEventPayload
    expect(parsed.vaultId).toBe(vaultId)
    expect(parsed.oldEndTimestamp.toISOString()).toBe('2026-01-01T00:00:00.000Z')
    expect(parsed.newEndTimestamp.toISOString()).toBe('2026-02-01T00:00:00.000Z')
  })

  it('rejects a deadline_extended event whose new deadline is not later', () => {
    const vaultId = '550e8400-e29b-41d4-a716-446655440201'

    const rawEvent = createRawHorizonEvent(
      'deadline_extended',
      {
        vaultId,
        oldEndTimestamp: '2026-02-01T00:00:00.000Z',
        newEndTimestamp: '2026-02-01T00:00:00.000Z'
      },
      { topic: ['deadline_extended', vaultId] }
    )

    const result = parseHorizonEvent(rawEvent)

    expect(result.success).toBe(false)
    expect(result).toMatchObject({ error: expect.stringContaining('Failed to parse payload') })
  })

  it('returns a structured parse failure for malformed required payload fields', () => {
    const rawEvent = createRawHorizonEvent('vault_created', {
      vaultId: VAULT_ID,
      amount: '1000.0000000',
      startTimestamp: '2026-01-01T00:00:00.000Z',
      endTimestamp: '2026-02-01T00:00:00.000Z',
      successDestination: 'GSUCCESSDEST',
      failureDestination: 'GFAILUREDEST'
    })

    const result = parseHorizonEvent(rawEvent)

    expect(result.success).toBe(false)
    expect(result).toMatchObject({
      error: 'Failed to parse payload for event type: vault_created',
      details: { eventType: 'vault_created' }
    })
  })

  it('parses contract dispute and verified-release topics with nativeToScVal payloads', () => {
    const disputed = parseHorizonEvent(createRawVaultDisputedEvent(VAULT_ID))
    expect(disputed.success).toBe(true)
    if (disputed.success) {
      expect(disputed.event.eventType).toBe('vault_disputed')
      expect(disputed.event.payload).toMatchObject({ vaultId: VAULT_ID, status: 'disputed' })
    }

    const resolved = parseHorizonEvent(createRawVaultDisputeResolvedEvent(VAULT_ID, 'active'))
    expect(resolved.success).toBe(true)
    if (resolved.success) {
      expect(resolved.event.eventType).toBe('vault_dispute_resolved')
      expect((resolved.event.payload as VaultEventPayload).status).toBe('active')
    }

    const milestone = parseHorizonEvent(createRawMilestoneDisputedEvent(VAULT_ID, 1, 2))
    expect(milestone.success).toBe(true)
    if (milestone.success) {
      expect(milestone.event.eventType).toBe('milestone_disputed')
      const payload = milestone.event.payload as MilestoneDisputedEventPayload
      expect(payload.vaultId).toBe(VAULT_ID)
      expect(payload.milestoneIndex).toBe(1)
      expect(payload.approvalsCleared).toBe(2)
    }

    const released = parseHorizonEvent(createRawVerifiedReleasedEvent(VAULT_ID, 250_000_000n))
    expect(released.success).toBe(true)
    if (released.success) {
      expect(released.event.eventType).toBe('verified_released')
      const payload = released.event.payload as VerifiedReleasedEventPayload
      expect(payload.vaultId).toBe(VAULT_ID)
      expect(payload.releasedAmount).toBe('250000000')
    }
  })
})
