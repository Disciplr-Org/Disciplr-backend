#![no_std]
#![allow(
    missing_docs,
    deprecated,
    clippy::too_many_arguments,
    clippy::lint_groups_priority
)]
//! Disciplr Accountability Vault
//!
//! A Soroban smart contract implementing programmable time-locked capital vaults
//! for accountability staking. A creator stakes funds toward a goal with one or
//! more milestones. A designated verifier set confirms check-ins / milestone
//! completion via M-of-N threshold approval. On success the staked capital is
//! released to the `success_destination`; on a missed deadline the capital is
//! slashed to the `failure_destination` (e.g. a charity or forfeit address).
//!
//! Lifecycle: create_vault -> stake | stake_from -> (check_in)* -> claim | claim_milestone | slash_on_miss
//! Funds movement is modeled via the SEP-41 token client (`stake`, `stake_from`,
//! `claim`, `slash_on_miss`, `withdraw`). The contract enforces the state machine,
//! authorization, and deadline rules on-chain.
//! An active vault may only be refunded by `withdraw` through the first 24 hours
//! after staking, before its deadline, and before any milestone is verified.
//!
//! Settlement behavior:
//! - On success (all milestones verified before deadline): `claim` or `claim_milestone`
//!   releases funds to `success_destination`.
//! - On deadline miss with partial completion: `slash_on_miss` pays verified-but-unclaimed
//!   milestones to `success_destination` and slashes only the unverified remainder to
//!   `failure_destination`. This ensures users receive credit for completed work.
//! - On deadline miss with no completion: the full staked amount is slashed to
//!   `failure_destination`.
//!
//! Security invariants:
//! - Checks-Effects-Interactions: vault state (status, staked, milestones) is persisted to
//!   storage BEFORE any external token::Client call in `slash_on_miss`, `claim`,
//!   `claim_milestone`, and `withdraw`. This ensures the vault reaches a terminal
//!   or updated state even if the downstream token call panics or re-enters.
//! - Emergency pause: an explicit guardian address distinct from creator and
//!   destinations set at `create_vault` time may call `emergency_pause` to block
//!   `slash_on_miss`, `claim`, `claim_milestone`, and `withdraw` during disputes
//!   or incidents. Pauses and disputes are bounded in duration (max 14 days).
//! - M-of-N verifier approvals: `check_in` requires `approval_threshold` distinct
//!   verifier (or oracle) approvals before flipping a milestone to verified.
//!   Double-approval by the same address is rejected with `Error::AlreadyApproved`.
//!
//! Extended features:
//! - `stake_from`: allowance-based staking via SEP-41 `transfer_from`, enabling
//!   backend-driven flows without requiring the creator to call the contract directly.
//!   The staked amount is measured as the actual contract balance delta to guard
//!   against fee-on-transfer tokens.
//! - `extend_deadline`: joint creator + all-verifiers extension of `end_timestamp`
//!   while the vault is `Active` and before the original deadline passes.
//! - oracle support in `check_in`: an optional authorized oracle address may
//!   confirm milestones in addition to the designated verifier set; the source
//!   (`"oracle"` vs `"verifier"`) is included in the emitted event for backend parsing.

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, BytesN, Env,
    String, Symbol, Vec,
};

/// Maximum allowed horizon between vault creation and its deadline.
///
/// 5 years in seconds. Prevents vaults from locking storage TTL guarantees
/// indefinitely and keeps analytics meaningful.
const MAX_DEADLINE_HORIZON: u64 = 5 * 365 * 24 * 60 * 60;

/// Grace period after staking during which the creator may withdraw an
/// unverified, active vault (24 hours in seconds).
pub const WITHDRAW_GRACE_SECS: u64 = 24 * 60 * 60;

/// Maximum duration (14 days in seconds) that a guardian can pause a vault
/// or keep it in dispute.
pub const MAX_PAUSE_DURATION: u64 = 14 * 24 * 60 * 60;

/// Minimum allowed dispute window duration (1 hour in seconds).
pub const MIN_DISPUTE_WINDOW: u64 = 60 * 60;

/// Maximum allowed dispute window duration (30 days in seconds).
pub const MAX_DISPUTE_WINDOW: u64 = 30 * 24 * 60 * 60;

/// Maximum allowed length in bytes for a milestone title.
pub const MAX_TITLE_LEN: usize = 128;

/// Storage keys for the contract.
#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    /// The vault configuration and current state.
    Vault(String),
    /// Per-vault, per-milestone check-in timestamp (vault_id, milestone_index).
    /// Stored in persistent storage with TTL management.
    CheckIn(String, u32),
    /// Per-vault, per-milestone list of addresses that have approved (vault_id, milestone_index).
    /// Used for M-of-N tracking. Stored in persistent storage with TTL management.
    MilestoneApprovals(String, u32),
}

/// Lifecycle state of the vault, mirroring the backend `PersistedVault.status`.
#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VaultStatus {
    /// Created but not yet funded.
    Draft = 0,
    /// Funded and counting down to its deadline.
    Active = 1,
    /// All milestones verified; funds released to success destination.
    Completed = 2,
    /// Deadline passed without completion; funds slashed.
    Failed = 3,
    /// Cancelled by the creator before activation.
    Cancelled = 4,
    /// Admin hold: entered from Active by the admin (guardian). Blocks
    /// `slash_on_miss` and `claim` until the admin resolves the dispute
    /// back to `Active`, or directly to `Completed` or `Failed`.
    Disputed = 5,
}

/// Destination addresses for vault settlement outcomes.
///
/// Grouping these two destinations into a single parameter keeps `create_vault`
/// within Soroban's 10-parameter limit while preserving readable call sites.
#[contracttype]
#[derive(Clone)]
pub struct Destinations {
    /// Destination for released funds on success.
    pub success: Address,
    /// Destination for slashed funds on a missed deadline.
    pub failure: Address,
}

/// Verifier configuration for M-of-N milestone approval.
///
/// Grouping these two fields into a single parameter keeps `create_vault`
/// within Soroban's 10-parameter limit while preserving readable call sites.
#[contracttype]
#[derive(Clone)]
pub struct VerifierSet {
    /// Set of addresses authorized to approve milestones via `check_in`.
    pub verifiers: Vec<Address>,
    /// Minimum number of distinct approvals required to verify a milestone.
    pub threshold: u32,
}

/// Additional vault configuration parameters grouped to keep `create_vault`
/// within Soroban's 10-parameter limit.
#[contracttype]
#[derive(Clone)]
pub struct VaultOptions {
    /// Optional oracle address that may confirm milestones alongside the verifier set.
    pub oracle: Option<Address>,
    /// Explicit emergency guardian address (distinct from creator, success destination, and sole verifier).
    pub guardian: Address,
    /// Per-vault dispute window in seconds, bounded to `[MIN_DISPUTE_WINDOW, MAX_DISPUTE_WINDOW]`.
    pub dispute_window: u64,
}

/// A single accountability milestone within a vault.
#[contracttype]
#[derive(Clone)]
pub struct Milestone {
    /// Human-readable title describing the milestone goal.
    pub title: String,
    /// Portion of the staked amount tied to this milestone.
    pub amount: i128,
    /// UNIX timestamp (seconds) by which the milestone must be checked in.
    pub due_date: u64,
    /// Whether enough distinct verifiers / oracle have approved this milestone.
    pub verified: bool,
    /// Whether this milestone's funds have already been released via `claim_milestone`.
    pub released: bool,
}

/// Full on-chain vault record.
#[contracttype]
#[derive(Clone)]
pub struct Vault {
    /// Address that created the vault and owns the staked funds.
    pub creator: Address,
    /// Set of addresses authorized to approve milestones via `check_in`.
    /// A milestone is verified once at least `approval_threshold` distinct members
    /// (or the oracle) have approved it.
    pub verifiers: Vec<Address>,
    /// Minimum number of distinct approvals required to verify a milestone (M of N).
    pub approval_threshold: u32,
    /// Optional oracle address that may confirm milestones alongside the verifier set.
    /// Enables automated milestone verification driven by the backend oracle job.
    pub oracle: Option<Address>,
    /// SEP-41 token used for staking.
    pub token: Address,
    /// Total staked amount (sum of milestone amounts).
    pub amount: i128,
    /// Actual amount received by the contract via `stake` or `stake_from`,
    /// measured as the balance delta to handle fee-on-transfer tokens correctly.
    pub staked: i128,
    /// UNIX timestamp (seconds) when the vault was funded.
    pub staked_at: u64,
    /// Destination for released funds on success.
    pub success_destination: Address,
    /// Destination for slashed funds on a missed deadline.
    pub failure_destination: Address,
    /// Overall vault deadline (seconds since epoch, UTC).
    pub end_timestamp: u64,
    /// Current lifecycle state of the vault.
    pub status: VaultStatus,
    /// Ordered list of milestones with amounts, due dates, and verification status.
    pub milestones: Vec<Milestone>,
    /// Address authorized to pause and unpause this vault in emergencies.
    pub guardian: Address,
    /// Per-vault dispute window in seconds during which the creator may dispute a verified milestone.
    pub dispute_window: u64,
    /// When true, `slash_on_miss`, `claim`, and active `withdraw` are blocked.
    pub paused: bool,
    /// Timestamp until which the pause is active.
    pub paused_until: u64,
    /// Timestamp until which a dispute is active.
    pub disputed_until: u64,
}

/// Errors surfaced to callers. Numbered for stable client mapping.
#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Error {
    /// Vault storage already exists for the given `vault_id`.
    AlreadyInitialized = 1,
    /// No vault found for the given `vault_id`.
    NotInitialized = 2,
    /// Amount is zero or negative.
    InvalidAmount = 3,
    /// Deadline is in the past, exceeds vault end, or beyond the 5-year horizon.
    InvalidDeadline = 4,
    /// Milestone list is empty.
    NoMilestones = 5,
    /// Operation requires the vault to be in `Draft` state.
    NotDraft = 6,
    /// Operation requires the vault to be in `Active` state.
    NotActive = 7,
    /// Caller is not permitted for this operation (backward compatibility).
    Unauthorized = 8, // backward compatibility
    /// Caller is not the vault creator.
    NotCreator = 23,
    /// Caller is not a member of the verifier set.
    NotVerifier = 24,
    /// Caller is neither the creator nor a verifier.
    NotCreatorOrVerifier = 25,
    /// Vault has already been funded; cannot stake again.
    AlreadyStaked = 9,
    /// Milestone index is outside the valid range.
    MilestoneIndexOutOfRange = 10,
    /// Milestone has already reached the verification threshold.
    MilestoneAlreadyVerified = 11,
    /// Current time has reached the milestone or vault deadline.
    DeadlinePassed = 12,
    /// Current time has not yet reached the vault deadline.
    DeadlineNotReached = 13,
    /// Not all milestones have been verified.
    MilestonesIncomplete = 14,
    /// Vault staked balance is zero; nothing to withdraw.
    NothingToWithdraw = 15,
    /// Received amount does not match the declared vault amount.
    AmountMismatch = 16,
    /// `stake_from` was called but the spender's token allowance from `from`
    /// is less than the vault's staking amount.
    InsufficientAllowance = 17,
    /// Operation blocked because the vault is currently paused by the guardian.
    Paused = 18,
    /// The caller has already approved this milestone and may not approve again.
    AlreadyApproved = 19,
    /// The `verifiers` list provided to `create_vault` is empty.
    NoVerifiers = 20,
    /// `approval_threshold` is zero or exceeds the number of verifiers.
    InvalidThreshold = 21,
    /// `reclaim_after_settlement` was called while `staked` is non-zero.
    StakedRemaining = 22,
    /// Operation rejected because the vault is in `Disputed` state.
    VaultDisputed = 27,
    /// `failure_destination` is the same as `creator`, which would nullify the
    /// accountability mechanism by returning slashed funds to the creator.
    InvalidFailureDestination = 26,
    /// Bulk claim is rejected after at least one milestone was claimed individually.
    PartiallyReleased = 28,
    /// The requested milestone has already been released.
    MilestoneAlreadyReleased = 29,
    /// Milestone title exceeds the maximum allowed length (128 bytes).
    TitleTooLong = 30,
    /// Guardian cannot be the creator, success destination, or the sole verifier.
    InvalidGuardian = 31,
    /// The active vault's refund grace period has expired.
    WithdrawWindowClosed = 32,
    /// An active vault cannot be withdrawn after any milestone has been verified.
    WithdrawBlockedByVerifiedMilestone = 33,
    /// Dispute window is outside the `[MIN_DISPUTE_WINDOW, MAX_DISPUTE_WINDOW]` bounds.
    InvalidDisputeWindow = 34,
    /// Milestone has no check-in record and cannot be disputed.
    MilestoneNotDisputable = 35,
}

/// Accountability vault contract entry point.
///
/// Hosts multiple independent vaults keyed by `vault_id`, each enforcing a
/// time-locked staking lifecycle with milestone verification and slash-on-miss.
#[contract]
pub struct AccountabilityVault;

#[contractimpl]
#[allow(deprecated)]
impl AccountabilityVault {
    /// Creates a new accountability vault in `Draft` state.
    ///
    /// `verifiers` is the set of addresses authorized to confirm milestones via
    /// `check_in`. `approval_threshold` is the minimum distinct approvals needed
    /// to mark a milestone verified (M-of-N; must be >= 1 and <= verifiers.len()).
    /// `options` groups `oracle`, `guardian`, and `dispute_window` (bounded to
    /// `[MIN_DISPUTE_WINDOW, MAX_DISPUTE_WINDOW]`) to stay within Soroban's
    /// 10-parameter limit.
    pub fn create_vault(
        env: Env,
        vault_id: String,
        creator: Address,
        verifier_set: VerifierSet,
        token: Address,
        amount: i128,
        destinations: Destinations,
        end_timestamp: u64,
        milestones: Vec<Milestone>,
        options: VaultOptions,
    ) -> Result<(), Error> {
        creator.require_auth();

        let key = DataKey::Vault(vault_id.clone());
        if env.storage().persistent().has(&key) {
            return Err(Error::AlreadyInitialized);
        }
        if verifier_set.verifiers.is_empty() {
            return Err(Error::NoVerifiers);
        }
        if verifier_set.threshold == 0 || verifier_set.threshold > verifier_set.verifiers.len() {
            return Err(Error::InvalidThreshold);
        }
        let verifiers = verifier_set.verifiers;
        let approval_threshold = verifier_set.threshold;
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let now = env.ledger().timestamp();
        if end_timestamp <= now {
            return Err(Error::InvalidDeadline);
        }
        if end_timestamp > now.saturating_add(MAX_DEADLINE_HORIZON) {
            return Err(Error::InvalidDeadline);
        }
        if milestones.is_empty() {
            return Err(Error::NoMilestones);
        }
        if destinations.failure == creator {
            return Err(Error::InvalidFailureDestination);
        }
        let VaultOptions {
            oracle,
            guardian,
            dispute_window,
        } = options;
        if guardian == creator
            || guardian == destinations.success
            || (verifiers.len() == 1 && verifiers.get(0).is_some_and(|v| v == guardian))
        {
            return Err(Error::InvalidGuardian);
        }
        if !(MIN_DISPUTE_WINDOW..=MAX_DISPUTE_WINDOW).contains(&dispute_window) {
            return Err(Error::InvalidDisputeWindow);
        }

        let mut sum: i128 = 0;
        for m in milestones.iter() {
            if m.title.len() > MAX_TITLE_LEN as u32 {
                return Err(Error::TitleTooLong);
            }
            if m.amount <= 0 {
                return Err(Error::InvalidAmount);
            }
            if m.due_date > end_timestamp {
                return Err(Error::InvalidDeadline);
            }
            sum += m.amount;
        }
        if sum != amount {
            return Err(Error::AmountMismatch);
        }

        // Ensure all milestones are initialised with released = false.
        let mut init_milestones = Vec::new(&env);
        for m in milestones.iter() {
            init_milestones.push_back(Milestone {
                title: m.title,
                amount: m.amount,
                due_date: m.due_date,
                verified: m.verified,
                released: false,
            });
        }

        let vault = Vault {
            creator: creator.clone(),
            verifiers,
            approval_threshold,
            oracle,
            token,
            amount,
            staked: 0,
            staked_at: 0,
            success_destination: destinations.success,
            failure_destination: destinations.failure,
            end_timestamp,
            status: VaultStatus::Draft,
            milestones: init_milestones,
            guardian,
            dispute_window,
            paused: false,
            paused_until: 0,
            disputed_until: 0,
        };
        env.storage().persistent().set(&key, &vault);
        Self::extend_ttl(&env, &key);

        env.events()
            .publish((Symbol::new(&env, "vault_created"), vault_id), amount);
        Ok(())
    }

    /// Funds the vault by transferring `amount` of the staking token from the
    /// creator into the contract, moving the vault from `Draft` to `Active`.
    ///
    /// The actual received amount is measured as the contract balance delta to
    /// correctly account for fee-on-transfer tokens. If the received amount is
    /// less than the declared `vault.amount`, the call is rejected with
    /// `Error::AmountMismatch`.
    pub fn stake(env: Env, vault_id: String, from: Address) -> Result<(), Error> {
        from.require_auth();
        let mut vault: Vault = Self::load(&env, &vault_id)?;

        if vault.status != VaultStatus::Draft {
            return Err(Error::NotDraft);
        }
        if from != vault.creator {
            return Err(Error::Unauthorized);
        }
        if vault.staked != 0 {
            return Err(Error::AlreadyStaked);
        }

        let client = token::Client::new(&env, &vault.token);
        let contract_addr = env.current_contract_address();
        let balance_before = client.balance(&contract_addr);
        client.transfer(&from, &contract_addr, &vault.amount);
        let received = client.balance(&contract_addr) - balance_before;
        if received < vault.amount {
            return Err(Error::AmountMismatch);
        }

        vault.staked = received;
        vault.staked_at = env.ledger().timestamp();
        vault.status = VaultStatus::Active;
        let key = DataKey::Vault(vault_id.clone());
        env.storage().persistent().set(&key, &vault);
        Self::extend_ttl(&env, &key);

        env.events()
            .publish((Symbol::new(&env, "vault_staked"), vault_id), vault.staked);
        Ok(())
    }

    /// Allowance-based staking variant using SEP-41 `transfer_from`.
    ///
    /// Enables a backend or authorized spender account to drive the staking flow
    /// without requiring the creator to call the contract directly. The creator
    /// must first call `token.approve(spender, amount)` to grant the allowance.
    ///
    /// - `from`: the creator / token holder whose balance is pulled.
    /// - `spender`: the account that holds the allowance and must authorize this call.
    ///
    /// Like `stake`, the received amount is measured via balance delta to handle
    /// fee-on-transfer tokens. Returns `Error::InsufficientAllowance` when the
    /// spender's allowance from `from` is below the vault's staking amount.
    pub fn stake_from(
        env: Env,
        vault_id: String,
        from: Address,
        spender: Address,
    ) -> Result<(), Error> {
        spender.require_auth();
        let mut vault: Vault = Self::load(&env, &vault_id)?;

        if vault.status != VaultStatus::Draft {
            return Err(Error::NotDraft);
        }
        if from != vault.creator {
            return Err(Error::Unauthorized);
        }
        if vault.staked != 0 {
            return Err(Error::AlreadyStaked);
        }

        let client = token::Client::new(&env, &vault.token);

        // Validate the spender's allowance covers the required stake before
        // attempting the transfer, to surface a clear error on under-approval.
        let allowance = client.allowance(&from, &spender);
        if allowance < vault.amount {
            return Err(Error::InsufficientAllowance);
        }

        let contract_addr = env.current_contract_address();
        let balance_before = client.balance(&contract_addr);
        client.transfer_from(&spender, &from, &contract_addr, &vault.amount);
        let received = client.balance(&contract_addr) - balance_before;
        if received < vault.amount {
            return Err(Error::AmountMismatch);
        }

        vault.staked = received;
        vault.staked_at = env.ledger().timestamp();
        vault.status = VaultStatus::Active;
        let key = DataKey::Vault(vault_id.clone());
        env.storage().persistent().set(&key, &vault);
        Self::extend_ttl(&env, &key);

        env.events()
            .publish((Symbol::new(&env, "vault_staked"), vault_id), vault.staked);
        Ok(())
    }

    /// Records an approval for a milestone from a verifier or oracle, flipping
    /// `Milestone.verified` once `approval_threshold` distinct approvals are
    /// accumulated.
    ///
    /// `evidence_hash` is a 32-byte SHA-256 (or equivalent) digest of the
    /// off-chain evidence artifact (e.g. IPFS CID hash, document hash). It is
    /// stored alongside the check-in timestamp and emitted in the
    /// `milestone_checked_in` event so that on-chain records are
    /// cryptographically bound to off-chain evidence.
    ///
    /// Double-approval by the same address is rejected with `Error::AlreadyApproved`.
    /// The emitted event includes a `source` topic (`"verifier"` or `"oracle"`) so
    /// the backend event parser can distinguish automated oracle confirmations from
    /// human verifier sign-offs.
    pub fn check_in(
        env: Env,
        vault_id: String,
        caller: Address,
        milestone_index: u32,
        evidence_hash: BytesN<32>,
    ) -> Result<(), Error> {
        caller.require_auth();
        let mut vault: Vault = Self::load(&env, &vault_id)?;

        if vault.status != VaultStatus::Active {
            return Err(Error::NotActive);
        }

        let is_verifier = vault.verifiers.iter().any(|v| v == caller);
        let is_oracle = vault.oracle.as_ref().is_some_and(|o| o == &caller);
        if !is_verifier && !is_oracle {
            return Err(Error::Unauthorized);
        }

        if milestone_index >= vault.milestones.len() {
            return Err(Error::MilestoneIndexOutOfRange);
        }

        let mut milestone = vault
            .milestones
            .get(milestone_index)
            .ok_or(Error::MilestoneIndexOutOfRange)?;
        if milestone.verified {
            return Err(Error::MilestoneAlreadyVerified);
        }
        if env.ledger().timestamp() > milestone.due_date {
            return Err(Error::DeadlinePassed);
        }

        // M-of-N approval tracking: load or initialize the per-milestone approval list.
        // Key now includes vault_id to scope approvals per vault.
        let approvals_key = DataKey::MilestoneApprovals(vault_id.clone(), milestone_index);
        let mut approvals: Vec<Address> = env
            .storage()
            .persistent()
            .get(&approvals_key)
            .unwrap_or_else(|| Vec::new(&env));

        // Prevent double-approval by the same address.
        if approvals.iter().any(|a| a == caller) {
            return Err(Error::AlreadyApproved);
        }

        approvals.push_back(caller.clone());
        env.storage().persistent().set(&approvals_key, &approvals);
        Self::extend_ttl(&env, &approvals_key);

        // Flip the milestone verified and record the timestamp once the threshold is reached.
        // Only count approvals from addresses that are currently in the verifier set or are the oracle.
        let valid_approvals: u32 = approvals
            .iter()
            .filter(|addr| {
                vault.verifiers.iter().any(|v| v == *addr)
                    || vault.oracle.as_ref().is_some_and(|o| o == addr)
            })
            .count() as u32;

        if valid_approvals >= vault.approval_threshold {
            milestone.verified = true;
            vault.milestones.set(milestone_index, milestone.clone());
            let checkin_key = DataKey::CheckIn(vault_id.clone(), milestone_index);
            env.storage().persistent().set(
                &checkin_key,
                &(env.ledger().timestamp(), evidence_hash.clone()),
            );
            Self::extend_ttl(&env, &checkin_key);
            let key = DataKey::Vault(vault_id.clone());
            env.storage().persistent().set(&key, &vault);
            Self::extend_ttl(&env, &key);
        }

        let source = if is_oracle {
            symbol_short!("oracle")
        } else {
            symbol_short!("verifier")
        };
        env.events().publish(
            (
                Symbol::new(&env, "milestone_checked_in"),
                vault_id,
                caller,
                source,
            ),
            (milestone_index, evidence_hash, milestone.verified),
        );
        Ok(())
    }

    /// Extends the vault's `end_timestamp` to a later point in time.
    ///
    /// Requires authorization from the vault's `creator` and all `verifiers`,
    /// ensuring no single party can unilaterally push out the deadline.
    ///
    /// Constraints:
    /// - Vault must be `Active`.
    /// - The current ledger time must be before the existing `end_timestamp`.
    /// - `new_end_timestamp` must be strictly greater than the current `end_timestamp`.
    /// - All existing milestone `due_date` values must be `<= new_end_timestamp`.
    pub fn extend_deadline(
        env: Env,
        vault_id: String,
        creator: Address,
        new_end_timestamp: u64,
    ) -> Result<(), Error> {
        creator.require_auth();
        let mut vault: Vault = Self::load(&env, &vault_id)?;

        if creator != vault.creator {
            return Err(Error::Unauthorized);
        }
        // All verifiers must co-sign the extension; no single party can push out the deadline.
        for v in vault.verifiers.iter() {
            v.require_auth();
        }

        if vault.status != VaultStatus::Active {
            return Err(Error::NotActive);
        }
        if env.ledger().timestamp() >= vault.end_timestamp {
            return Err(Error::DeadlinePassed);
        }
        if new_end_timestamp <= vault.end_timestamp {
            return Err(Error::InvalidDeadline);
        }
        // Preserve the invariant: every milestone due_date <= end_timestamp.
        for m in vault.milestones.iter() {
            if m.due_date > new_end_timestamp {
                return Err(Error::InvalidDeadline);
            }
        }

        let old_end = vault.end_timestamp;
        vault.end_timestamp = new_end_timestamp;
        let key = DataKey::Vault(vault_id.clone());
        env.storage().persistent().set(&key, &vault);
        Self::extend_ttl(&env, &key);

        env.events().publish(
            (Symbol::new(&env, "deadline_extended"), vault_id),
            (old_end, new_end_timestamp),
        );
        Ok(())
    }

    /// Slashes the staked capital to the `failure_destination` once the vault
    /// deadline has passed and not all milestones were verified. Permissionless:
    /// anyone may trigger the slash after the deadline (e.g. a backend keeper).
    ///
    /// Verified but unclaimed milestones are paid to the `success_destination`
    /// and only the unverified remainder is slashed to the `failure_destination`.
    /// This ensures users receive credit for completed work even if they miss
    /// the claim deadline.
    ///
    /// Checks-Effects-Interactions: vault status is set to `Failed`, milestones
    /// are marked `released`, and `staked` is zeroed in storage BEFORE any
    /// external token transfers, ensuring the terminal state is committed even
    /// if a transfer call panics.
    pub fn slash_on_miss(env: Env, vault_id: String) -> Result<(), Error> {
        let mut vault: Vault = Self::load(&env, &vault_id)?;
        let now = env.ledger().timestamp();

        // Check Disputed before NotActive so callers get the specific error code.
        // If dispute has expired, automatically return to Active semantics.
        if vault.status == VaultStatus::Disputed {
            if now <= vault.disputed_until {
                return Err(Error::VaultDisputed);
            }
            vault.status = VaultStatus::Active;
        }
        if vault.status != VaultStatus::Active {
            return Err(Error::NotActive);
        }
        if Self::is_paused(&vault, now) {
            return Err(Error::Paused);
        }
        if now <= vault.end_timestamp {
            return Err(Error::DeadlineNotReached);
        }
        if Self::all_verified(&vault) {
            return Err(Error::MilestonesIncomplete);
        }

        // CEI: 1. Calculate verified-unreleased and unverified amounts
        let mut verified_unreleased: i128 = 0;
        for i in 0..vault.milestones.len() {
            let m = vault
                .milestones
                .get(i)
                .ok_or(Error::MilestoneIndexOutOfRange)?;
            if m.verified && !m.released {
                verified_unreleased = verified_unreleased
                    .checked_add(m.amount)
                    .ok_or(Error::InvalidAmount)?;
            }
        }

        let slashed = vault
            .staked
            .checked_sub(verified_unreleased)
            .ok_or(Error::InvalidAmount)?;

        // CEI: 2. Update state effects - mark verified milestones as released
        for i in 0..vault.milestones.len() {
            let mut m = vault
                .milestones
                .get(i)
                .ok_or(Error::MilestoneIndexOutOfRange)?;
            if m.verified && !m.released {
                m.released = true;
                vault.milestones.set(i, m);
            }
        }

        let success_destination = vault.success_destination.clone();
        let failure_destination = vault.failure_destination.clone();
        let token_addr = vault.token.clone();
        vault.status = VaultStatus::Failed;
        vault.staked = 0;

        // CEI: 3. Persist state BEFORE external token calls
        let key = DataKey::Vault(vault_id.clone());
        env.storage().persistent().set(&key, &vault);
        Self::extend_ttl(&env, &key);

        // CEI: 4. External interactions - pay verified milestones to success, remainder to failure
        let client = token::Client::new(&env, &token_addr);

        if verified_unreleased > 0 {
            client.transfer(
                &env.current_contract_address(),
                &success_destination,
                &verified_unreleased,
            );
            env.events().publish(
                (Symbol::new(&env, "verified_released"), vault_id.clone()),
                verified_unreleased,
            );
        }

        if slashed > 0 {
            client.transfer(
                &env.current_contract_address(),
                &failure_destination,
                &slashed,
            );
            env.events()
                .publish((Symbol::new(&env, "vault_slashed"), vault_id), slashed);
        }

        Ok(())
    }

    /// Releases the staked capital to the `success_destination` once every
    /// milestone has been verified. Callable by the creator or any member of
    /// the verifier set.
    ///
    /// Checks-Effects-Interactions: vault status is set to `Completed` and
    /// `staked` is zeroed in storage BEFORE the external token transfer,
    /// ensuring the terminal state is committed even if the transfer call panics.
    pub fn claim(env: Env, vault_id: String, caller: Address) -> Result<(), Error> {
        caller.require_auth();
        let mut vault: Vault = Self::load(&env, &vault_id)?;
        let now = env.ledger().timestamp();

        // Check Disputed before NotActive so callers get the specific error code.
        // If dispute has expired, automatically return to Active semantics.
        if vault.status == VaultStatus::Disputed {
            if now <= vault.disputed_until {
                return Err(Error::VaultDisputed);
            }
            vault.status = VaultStatus::Active;
        }
        if vault.status != VaultStatus::Active {
            return Err(Error::NotActive);
        }
        if Self::is_paused(&vault, now) {
            return Err(Error::Paused);
        }
        let is_authorized = caller == vault.creator || vault.verifiers.iter().any(|v| v == caller);
        if !is_authorized {
            return Err(Error::Unauthorized);
        }
        if !Self::all_verified(&vault) {
            return Err(Error::MilestonesIncomplete);
        }
        // Guard: if any milestone was already claimed via claim_milestone, reject
        // bulk claim to prevent double-release confusion.
        if Self::any_released(&vault) {
            return Err(Error::PartiallyReleased);
        }

        // CEI: capture transfer values, update and persist state, then call external token.
        let released = vault.staked;
        let success_destination = vault.success_destination.clone();
        let token_addr = vault.token.clone();
        vault.status = VaultStatus::Completed;
        vault.staked = 0;
        let key = DataKey::Vault(vault_id.clone());
        env.storage().persistent().set(&key, &vault);
        Self::extend_ttl(&env, &key);

        token::Client::new(&env, &token_addr).transfer(
            &env.current_contract_address(),
            &success_destination,
            &released,
        );

        env.events()
            .publish((Symbol::new(&env, "vault_completed"), vault_id), released);
        Ok(())
    }

    /// Releases a single verified milestone's amount to the `success_destination`.
    ///
    /// Callable by the creator or verifier once the milestone at `index` is
    /// verified (via `check_in`). Tracks released milestones on the `Milestone`
    /// struct's `released` flag to prevent double-claiming.
    ///
    /// When the last milestone is claimed, the vault automatically transitions
    /// to `Completed`.
    ///
    /// Checks-Effects-Interactions: milestone `released` flag, `vault.staked`,
    /// and status are persisted BEFORE the external token transfer.
    pub fn claim_milestone(
        env: Env,
        vault_id: String,
        caller: Address,
        index: u32,
    ) -> Result<(), Error> {
        caller.require_auth();
        let mut vault: Vault = Self::load(&env, &vault_id)?;
        let now = env.ledger().timestamp();

        if vault.status == VaultStatus::Disputed {
            if now <= vault.disputed_until {
                return Err(Error::VaultDisputed);
            }
            vault.status = VaultStatus::Active;
        }
        if vault.status != VaultStatus::Active {
            return Err(Error::NotActive);
        }
        if Self::is_paused(&vault, now) {
            return Err(Error::Paused);
        }
        if caller != vault.creator && !vault.verifiers.iter().any(|v| v == caller) {
            return Err(Error::Unauthorized);
        }
        if index >= vault.milestones.len() {
            return Err(Error::MilestoneIndexOutOfRange);
        }

        let mut milestone = vault
            .milestones
            .get(index)
            .ok_or(Error::MilestoneIndexOutOfRange)?;
        if !milestone.verified {
            return Err(Error::MilestonesIncomplete);
        }
        if milestone.released {
            return Err(Error::MilestoneAlreadyReleased);
        }

        // CEI: 1. Capture values for external call
        let payout = milestone.amount;
        let success_destination = vault.success_destination.clone();
        let token_addr = vault.token.clone();
        let total_amount = vault.amount;

        // CEI: 2. Update state effects
        milestone.released = true;
        vault.milestones.set(index, milestone);
        vault.staked = vault
            .staked
            .checked_sub(payout)
            .ok_or(Error::InvalidAmount)?;

        let completed = Self::all_released(&vault);
        if completed {
            vault.status = VaultStatus::Completed;
        }

        // CEI: 3. Persist state BEFORE external token call
        let key = DataKey::Vault(vault_id.clone());
        env.storage().persistent().set(&key, &vault);
        Self::extend_ttl(&env, &key);

        // CEI: 4. External interactions
        let client = token::Client::new(&env, &token_addr);
        client.transfer(&env.current_contract_address(), &success_destination, &payout);

        env.events().publish(
            (Symbol::new(&env, "milestone_claimed"), vault_id.clone()),
            (index, payout),
        );

        if completed {
            // Emit cumulative released amount (sum of all claimed milestones)
            let mut total_released: i128 = 0;
            for m in vault.milestones.iter() {
                if m.released {
                    total_released = total_released
                        .checked_add(m.amount)
                        .ok_or(Error::InvalidAmount)?;
                }
            }
            env.events().publish(
                (Symbol::new(&env, "vault_completed"), vault_id),
                total_released,
            );
        }

        Ok(())
    }

    /// Cancels an unfunded (`Draft`) vault. Only the creator may cancel a
    /// draft; this path does not transfer tokens and emits `vault_cancelled`.
    pub fn cancel_vault(env: Env, vault_id: String, creator: Address) -> Result<(), Error> {
        creator.require_auth();
        let mut vault: Vault = Self::load(&env, &vault_id)?;

        if creator != vault.creator {
            return Err(Error::Unauthorized);
        }
        if vault.status != VaultStatus::Draft {
            return Err(Error::NotDraft);
        }

        vault.status = VaultStatus::Cancelled;
        let key = DataKey::Vault(vault_id.clone());
        env.storage().persistent().set(&key, &vault);
        Self::extend_ttl(&env, &key);

        env.events()
            .publish((Symbol::new(&env, "vault_cancelled"), vault_id), 0i128);
        Ok(())
    }

    /// Refunds the creator for an `Active` vault within 24 hours of staking,
    /// before its deadline and before any milestone is verified. The grace
    /// period boundary is inclusive; a refund is rejected only after it passes.
    /// A vault at or past its deadline cannot be withdrawn, so it remains
    /// eligible for `slash_on_miss`. Call `cancel_vault` to cancel a Draft.
    pub fn withdraw(env: Env, vault_id: String, creator: Address) -> Result<(), Error> {
        creator.require_auth();
        let mut vault: Vault = Self::load(&env, &vault_id)?;
        let now = env.ledger().timestamp();

        if creator != vault.creator {
            return Err(Error::Unauthorized);
        }
        if vault.status != VaultStatus::Active {
            return Err(Error::NotActive);
        }
        if Self::is_paused(&vault, now) {
            return Err(Error::Paused);
        }
        if now >= vault.end_timestamp {
            return Err(Error::DeadlinePassed);
        }
        if Self::any_verified(&vault) {
            return Err(Error::WithdrawBlockedByVerifiedMilestone);
        }
        if now > vault.staked_at.saturating_add(WITHDRAW_GRACE_SECS) {
            return Err(Error::WithdrawWindowClosed);
        }
        if vault.staked == 0 {
            return Err(Error::NothingToWithdraw);
        }

        // CEI: capture transfer values, update and persist state, then call external token.
        let refunded = vault.staked;
        let token_addr = vault.token.clone();
        vault.staked = 0;
        vault.status = VaultStatus::Cancelled;
        let key = DataKey::Vault(vault_id.clone());
        env.storage().persistent().set(&key, &vault);
        Self::extend_ttl(&env, &key);

        token::Client::new(&env, &token_addr).transfer(
            &env.current_contract_address(),
            &creator,
            &refunded,
        );

        env.events()
            .publish((Symbol::new(&env, "vault_withdrawn"), vault_id), refunded);
        Ok(())
    }

    /// Transitions an `Active` vault into `Disputed`, blocking `slash_on_miss` and
    /// `claim` until an admin resolves the dispute or the dispute duration expires.
    ///
    /// Only the `guardian` address may call this. The vault must be `Active`.
    /// Disputes are time-bounded up to a maximum of 14 days (`MAX_PAUSE_DURATION`).
    pub fn admin_dispute(
        env: Env,
        vault_id: String,
        admin: Address,
        duration: u64,
    ) -> Result<(), Error> {
        admin.require_auth();
        let mut vault: Vault = Self::load(&env, &vault_id)?;

        if admin != vault.guardian {
            return Err(Error::Unauthorized);
        }
        if vault.status != VaultStatus::Active {
            return Err(Error::NotActive);
        }

        let now = env.ledger().timestamp();
        let effective_duration = if duration == 0 {
            MAX_PAUSE_DURATION
        } else {
            duration.min(MAX_PAUSE_DURATION)
        };
        vault.status = VaultStatus::Disputed;
        vault.disputed_until = now.saturating_add(effective_duration);
        let key = DataKey::Vault(vault_id.clone());
        env.storage().persistent().set(&key, &vault);
        Self::extend_ttl(&env, &key);

        env.events()
            .publish((Symbol::new(&env, "vault_disputed"), vault_id), ());
        Ok(())
    }

    /// Resolves a `Disputed` vault to `Active`, `Completed`, or `Failed`.
    ///
    /// Only the `guardian` address may call this. `target` must be one of those
    /// three statuses; any other value is rejected with `Error::NotActive`.
    ///
    /// Resolving to `Completed` or `Failed` is a terminal administrative decision
    /// and does **not** trigger a token transfer — settlement still goes through
    /// `claim` (for Completed) or `slash_on_miss` (for Failed) once the vault is
    /// back in the appropriate resolved state.
    pub fn admin_resolve(
        env: Env,
        vault_id: String,
        admin: Address,
        target: VaultStatus,
    ) -> Result<(), Error> {
        admin.require_auth();
        let mut vault: Vault = Self::load(&env, &vault_id)?;

        if admin != vault.guardian {
            return Err(Error::Unauthorized);
        }
        if vault.status != VaultStatus::Disputed {
            return Err(Error::VaultDisputed);
        }

        match target {
            VaultStatus::Active | VaultStatus::Completed | VaultStatus::Failed => {}
            _ => return Err(Error::NotActive),
        }

        vault.status = target;
        vault.disputed_until = 0;
        let key = DataKey::Vault(vault_id.clone());
        env.storage().persistent().set(&key, &vault);
        Self::extend_ttl(&env, &key);

        env.events().publish(
            (Symbol::new(&env, "vault_dispute_resolved"), vault_id),
            target as u32,
        );
        Ok(())
    }

    /// Pauses the vault, blocking `slash_on_miss`, `claim`, `claim_milestone`, and active `withdraw`.
    ///
    /// Only the `guardian` address set at vault creation may call this function.
    /// Pauses are time-bounded up to a maximum of 14 days (`MAX_PAUSE_DURATION`).
    pub fn emergency_pause(
        env: Env,
        vault_id: String,
        guardian: Address,
        duration: u64,
    ) -> Result<(), Error> {
        guardian.require_auth();
        let mut vault: Vault = Self::load(&env, &vault_id)?;

        if guardian != vault.guardian {
            return Err(Error::Unauthorized);
        }
        let now = env.ledger().timestamp();
        let effective_duration = if duration == 0 {
            MAX_PAUSE_DURATION
        } else {
            duration.min(MAX_PAUSE_DURATION)
        };
        vault.paused = true;
        vault.paused_until = now.saturating_add(effective_duration);
        let key = DataKey::Vault(vault_id.clone());
        env.storage().persistent().set(&key, &vault);
        Self::extend_ttl(&env, &key);
        env.events()
            .publish((Symbol::new(&env, "vault_paused"), vault_id), true);
        Ok(())
    }

    /// Unpauses the vault, re-enabling `slash_on_miss`, `claim`, `claim_milestone`, and `withdraw`.
    ///
    /// Only the `guardian` address set at vault creation may call this function.
    pub fn emergency_unpause(env: Env, vault_id: String, guardian: Address) -> Result<(), Error> {
        guardian.require_auth();
        let mut vault: Vault = Self::load(&env, &vault_id)?;

        if guardian != vault.guardian {
            return Err(Error::Unauthorized);
        }
        vault.paused = false;
        vault.paused_until = 0;
        let key = DataKey::Vault(vault_id.clone());
        env.storage().persistent().set(&key, &vault);
        Self::extend_ttl(&env, &key);
        env.events()
            .publish((Symbol::new(&env, "vault_unpaused"), vault_id), false);
        Ok(())
    }

    /// Read-only accessor returning the current vault record.
    pub fn get_vault(env: Env, vault_id: String) -> Result<Vault, Error> {
        Self::load(&env, &vault_id)
    }

    /// Returns the indices of milestones that have not yet been verified, in ascending order.
    ///
    /// Used by the keeper job (`src/jobs/handlers.ts`) to determine slash targets without
    /// loading and filtering the full vault client-side. Returns an empty `Vec` when all
    /// milestones are verified. Returns `Error::NotInitialized` for unknown vault IDs.
    ///
    /// This function is read-only: it does not write to storage. The TTL bump performed
    /// by `Self::load` is the only storage access.
    pub fn get_unverified_milestone_indices(
        env: Env,
        vault_id: String,
    ) -> Result<Vec<u32>, Error> {
        let vault = Self::load(&env, &vault_id)?;
        let mut indices = Vec::new(&env);
        for i in 0..vault.milestones.len() {
            let m = vault
                .milestones
                .get(i)
                .ok_or(Error::MilestoneIndexOutOfRange)?;
            if !m.verified {
                indices.push_back(i);
            }
        }
        Ok(indices)
    }

    /// Disputes a previously verified milestone within the vault's configured `dispute_window`.
    ///
    /// Allows the vault creator to dispute a verified milestone on an `Active`,
    /// unpaused vault before it is released, resetting approvals and the check-in
    /// record so verifiers can conduct a fresh verification round. Rejects the call
    /// with `Error::DeadlinePassed` once `verified_at + vault.dispute_window` has elapsed.
    pub fn dispute_milestone(
        env: Env,
        vault_id: String,
        creator: Address,
        index: u32,
    ) -> Result<(), Error> {
        creator.require_auth();
        let mut vault: Vault = Self::load(&env, &vault_id)?;
        let now = env.ledger().timestamp();

        if vault.creator != creator {
            return Err(Error::Unauthorized);
        }
        if vault.status != VaultStatus::Active {
            return Err(Error::NotActive);
        }
        if Self::is_paused(&vault, now) {
            return Err(Error::Paused);
        }
        if index >= vault.milestones.len() {
            return Err(Error::MilestoneIndexOutOfRange);
        }

        let mut milestone = vault
            .milestones
            .get(index)
            .ok_or(Error::MilestoneIndexOutOfRange)?;
        if milestone.released {
            return Err(Error::MilestoneAlreadyReleased);
        }
        if !milestone.verified {
            return Err(Error::MilestonesIncomplete);
        }

        let (verified_at, _): (u64, BytesN<32>) = env
            .storage()
            .persistent()
            .get(&DataKey::CheckIn(vault_id.clone(), index))
            .ok_or(Error::MilestoneNotDisputable)?;

        let window_end = verified_at
            .checked_add(vault.dispute_window)
            .ok_or(Error::InvalidDeadline)?;
        if now > window_end {
            return Err(Error::DeadlinePassed);
        }

        milestone.verified = false;
        vault.milestones.set(index, milestone);

        // Match upstream's storage format
        let key = DataKey::Vault(vault_id.clone());
        env.storage().persistent().set(&key, &vault);
        Self::extend_ttl(&env, &key);

        // Reset per-milestone approvals and check-in record so verifiers can re-approve.
        let approvals_key = DataKey::MilestoneApprovals(vault_id.clone(), index);
        let check_in_key = DataKey::CheckIn(vault_id.clone(), index);
        let cleared_count: u32 = env
            .storage()
            .persistent()
            .get::<DataKey, Vec<Address>>(&approvals_key)
            .map(|a| a.len())
            .unwrap_or(0);

        env.storage().persistent().remove(&approvals_key);
        env.storage().persistent().remove(&check_in_key);

        env.events().publish(
            (Symbol::new(&env, "milestone_disputed"), vault_id),
            (index, cleared_count),
        );

        Ok(())
    }

    // ── internal helpers ────────────────────────────────────────────────

    fn load(env: &Env, vault_id: &String) -> Result<Vault, Error> {
        let key = DataKey::Vault(vault_id.clone());
        let vault = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::NotInitialized)?;
        Self::extend_ttl(env, &key);
        Ok(vault)
    }

    fn extend_ttl(env: &Env, key: &DataKey) {
        // Persistent storage TTL bumping: 30 days threshold, 30 days bump.
        // Approx 17280 ledgers per day.
        let threshold = 30 * 17280;
        let bump = 30 * 17280;
        env.storage().persistent().extend_ttl(key, threshold, bump);
    }

    fn all_verified(vault: &Vault) -> bool {
        for m in vault.milestones.iter() {
            if !m.verified {
                return false;
            }
        }
        true
    }

    fn all_released(vault: &Vault) -> bool {
        for m in vault.milestones.iter() {
            if !m.released {
                return false;
            }
        }
        true
    }

    fn any_verified(vault: &Vault) -> bool {
        for m in vault.milestones.iter() {
            if m.verified {
                return true;
            }
        }
        false
    }

    fn any_released(vault: &Vault) -> bool {
        for m in vault.milestones.iter() {
            if m.released {
                return true;
            }
        }
        false
    }

    fn is_paused(vault: &Vault, now: u64) -> bool {
        vault.paused && now <= vault.paused_until
    }
}

mod test;
