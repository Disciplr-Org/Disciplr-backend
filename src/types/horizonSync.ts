// Type definitions for Horizon Listener → Database Sync feature

// Event Types
export type EventType =
  | 'vault_created'
  | 'vault_completed'
  | 'vault_failed'
  | 'vault_cancelled'
  | 'milestone_created'
  | 'milestone_validated'
  | 'settlement_summary'
  | 'deadline_extended'
  | 'vault_disputed'
  | 'vault_dispute_resolved'
  | 'milestone_disputed'
  | 'verified_released'

// Parsed Event Interface
export interface ParsedEvent {
  eventId: string
  transactionHash: string
  eventIndex: number
  ledgerNumber: number
  eventType: EventType
  payload:
    | VaultEventPayload
    | MilestoneEventPayload
    | ValidationEventPayload
    | DeadlineExtendedEventPayload
    | MilestoneDisputedEventPayload
    | VerifiedReleasedEventPayload
}

// Event Payload Interfaces
export interface VaultEventPayload {
  vaultId: string
  creator?: string
  amount?: string
  startTimestamp?: Date
  endTimestamp?: Date
  successDestination?: string
  failureDestination?: string
  status?: 'active' | 'completed' | 'failed' | 'cancelled' | 'disputed'
}

export interface MilestoneEventPayload {
  milestoneId: string
  vaultId: string
  title: string
  description: string
  targetAmount: string
  deadline: Date
}

export interface ValidationEventPayload {
  validationId: string
  milestoneId: string
  validatorAddress: string
  validationResult: 'approved' | 'rejected' | 'pending_review'
  evidenceHash: string
  validatedAt: Date
}

/**
 * Emitted by `extend_deadline` in the accountability_vault contract.
 *
 * The on-chain event data is the `(old_end, new_end_timestamp)` u64 tuple; the
 * vault id travels in the second topic element.
 */
export interface DeadlineExtendedEventPayload {
  vaultId: string
  oldEndTimestamp: Date
  newEndTimestamp: Date
}

/** Emitted by `claim` and `slash_on_miss` in the accountability_vault contract. */
export interface SettlementSummaryEventPayload {
  releasedAmount: string
  slashedAmount: string
  verifiedCount: number
  finalStatus: 'completed' | 'slashed'
}

/**
 * Emitted by `dispute_milestone` in the accountability_vault contract.
 * `milestoneIndex` is the on-chain milestone index, which maps to
 * `milestones.sort_order`; `approvalsCleared` is the number of approvals the
 * contract reset.
 */
export interface MilestoneDisputedEventPayload {
  vaultId: string
  milestoneIndex: number
  approvalsCleared?: number
}

/**
 * Emitted by `slash_on_miss` before slashing when verified but unclaimed
 * milestones are paid out to the success destination.
 */
export interface VerifiedReleasedEventPayload {
  vaultId: string
  releasedAmount: string
}

// Database Entity Interfaces
export interface Milestone {
  id: string
  vaultId: string
  title: string
  description: string | null
  targetAmount: string
  currentAmount: string
  deadline: Date
  status: 'pending' | 'in_progress' | 'completed' | 'failed'
  createdAt: Date
  updatedAt: Date
}

export interface Validation {
  id: string
  milestoneId: string
  validatorAddress: string
  validationResult: 'approved' | 'rejected' | 'pending_review'
  evidenceHash: string | null
  validatedAt: Date
  createdAt: Date
}

export interface ProcessedEvent {
  eventId: string
  transactionHash: string
  eventIndex: number
  ledgerNumber: number
  processedAt: Date
  createdAt: Date
}

export interface FailedEvent {
  id: number
  eventId: string
  eventPayload: ParsedEvent
  errorMessage: string
  retryCount: number
  failedAt: Date
  createdAt: Date
}

export interface ListenerState {
  id: number
  serviceName: string
  lastProcessedLedger: number
  lastProcessedAt: Date
  createdAt: Date
  updatedAt: Date
}

/** Per-contract checkpoint stored in horizon_checkpoints. */
export interface HorizonCheckpoint {
  id: number
  contractAddress: string
  lastLedger: number
  lastPagingToken: string | null
  updatedAt: Date
  createdAt: Date
}

// Configuration Interfaces
export interface HorizonListenerConfig {
  horizonUrl: string
  contractAddresses: string[]
  startLedger?: number
  retryMaxAttempts: number
  retryBackoffMs: number
  shutdownTimeoutMs: number
  lagThreshold: number
}

export interface ProcessorConfig {
  maxRetries: number
  retryBackoffMs: number
  batchSize?: number
}

export interface BatchProcessingResult {
  total: number
  succeeded: number
  failed: number
  skipped: number
  durationMs: number
  results: ProcessingResult[]
}

export interface ProcessingResult {
  success: boolean
  eventId: string
  error?: string
  retryCount?: number
}

export interface RetryConfig {
  maxAttempts: number
  initialBackoffMs: number
  maxBackoffMs: number
  backoffMultiplier: number
}
