import type { PersistedVault } from '../types/vaults.js';
import type { MilestoneAggregate } from './analyticsBatchLoader.js';

export type VaultPerformanceStatus = 'on_track' | 'at_risk' | 'completed' | 'failed';

export interface VaultPerformanceMetrics {
  vault_id: string;
  status: string;
  performance: VaultPerformanceStatus;
  milestoneCount: number;
  completedMilestones: number;
  completionRatio: number;
  verifiedAmount: string;
  releasedAmount: string;
  daysToDeadline: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Pure performance & completion calculator for a vault.
 *
 * Rules:
 * - `completed` status -> `'completed'`
 * - `failed` or `cancelled` status -> `'failed'`
 * - Active/pending vaults: if `milestoneCount > 0` and `(elapsedRatio - completionRatio) > 0.25`,
 *   or if the deadline has passed with `completionRatio < 1`, returns `'at_risk'`.
 * - Otherwise returns `'on_track'`.
 */
export function getVaultPerformance(
  vault: PersistedVault,
  milestoneAgg?: MilestoneAggregate | null,
  now: Date = new Date(),
): VaultPerformanceMetrics {
  const dbCount = milestoneAgg?.milestoneCount ?? 0;
  const memCount = Array.isArray(vault.milestones) ? vault.milestones.length : 0;
  const milestoneCount = Math.max(dbCount, memCount);
  const completedMilestones = milestoneAgg?.completedMilestones ?? 0;
  const completionRatio =
    milestoneCount > 0
      ? Math.min(1, Math.max(0, completedMilestones / milestoneCount))
      : vault.status === 'completed'
        ? 1
        : 0;

  const startMs = new Date(vault.startDate).getTime();
  const endMs = new Date(vault.endDate).getTime();
  const nowMs = now.getTime();

  const daysToDeadline = Number.isFinite(endMs)
    ? Math.ceil((endMs - nowMs) / DAY_MS)
    : 0;

  let performance: VaultPerformanceStatus = 'on_track';
  if (vault.status === 'completed') {
    performance = 'completed';
  } else if (vault.status === 'failed' || vault.status === 'cancelled') {
    performance = 'failed';
  } else {
    const duration = endMs - startMs;
    const elapsedRatio =
      Number.isFinite(duration) && duration > 0
        ? Math.min(1, Math.max(0, (nowMs - startMs) / duration))
        : 0;

    if (
      (milestoneCount > 0 && elapsedRatio - completionRatio > 0.25) ||
      (Number.isFinite(endMs) && nowMs > endMs && completionRatio < 1)
    ) {
      performance = 'at_risk';
    }
  }

  const totalAmountNum = Number(vault.amount ?? '0');
  const verifiedAmount =
    milestoneCount > 0 && Number.isFinite(totalAmountNum)
      ? ((totalAmountNum * completedMilestones) / milestoneCount).toString()
      : vault.status === 'completed'
        ? String(vault.amount ?? '0')
        : '0';

  const releasedAmount =
    vault.status === 'completed' ? String(vault.amount ?? '0') : '0';

  return {
    vault_id: vault.id,
    status: vault.status,
    performance,
    milestoneCount,
    completedMilestones,
    completionRatio: Number(completionRatio.toFixed(4)),
    verifiedAmount,
    releasedAmount,
    daysToDeadline,
  };
}
