import { describe, it, expect } from '@jest/globals'
import {
  getFeatureFlagBucket,
  matchesFeatureFlagRule,
} from '../services/featureFlags.js'

describe('matchesFeatureFlagRule', () => {
  it('matches values with the in operator', () => {
    const rule = {
      attribute: 'plan',
      operator: 'in' as const,
      values: ['enterprise', 'business'],
    }

    expect(matchesFeatureFlagRule(rule, { plan: 'enterprise' })).toBe(true)
    expect(matchesFeatureFlagRule(rule, { plan: 'free' })).toBe(false)
    expect(matchesFeatureFlagRule(rule, {})).toBe(false)
  })

  it('matches negated values with the not_in operator', () => {
    const rule = {
      attribute: 'region',
      operator: 'not_in' as const,
      values: ['restricted', 'blocked'],
    }

    expect(matchesFeatureFlagRule(rule, { region: 'us-east' })).toBe(true)
    expect(matchesFeatureFlagRule(rule, { region: 'restricted' })).toBe(false)
    expect(matchesFeatureFlagRule(rule, {})).toBe(true)
  })
})

describe('getFeatureFlagBucket', () => {
  it('is stable for the same name and orgId', () => {
    const first = getFeatureFlagBucket('ENTERPRISE_ANALYTICS', 'org-123')
    const second = getFeatureFlagBucket('ENTERPRISE_ANALYTICS', 'org-123')

    expect(second).toBe(first)
    expect(first).toBe(68)
    expect(first).toBeGreaterThanOrEqual(0)
    expect(first).toBeLessThan(100)
  })

  it('returns an integer bucket within [0, 99]', () => {
    const bucket = getFeatureFlagBucket('ADVANCED_ANALYTICS', 'org-456')

    expect(Number.isInteger(bucket)).toBe(true)
    expect(bucket).toBeGreaterThanOrEqual(0)
    expect(bucket).toBeLessThan(100)
  })
})
