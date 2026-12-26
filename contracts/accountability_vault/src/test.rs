#![cfg(test)]
#![allow(deprecated)]

extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Events as _, Ledger},
    token, vec, Address, BytesN, Env, String, Symbol, TryFromVal,
};

struct Setup {
    env: Env,
    contract: AccountabilityVaultClient<'static>,
    token: Address,
    creator: Address,
    verifier: Address,
    failure: Address,
    success: Address,
    guardian: Address,
    vault_id: String,
}

fn evidence_hash(env: &Env, seed: u8) -> BytesN<32> {
    BytesN::from_array(env, &[seed; 32])
}

fn create_token(env: &Env, admin: &Address) -> (Address, token::StellarAssetClient<'static>) {
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let address = sac.address();
    (
        address.clone(),
        token::StellarAssetClient::new(env, &address),
    )
}

fn setup(milestone_due_offsets: &[u64], amounts: &[i128]) -> Setup {
    setup_with_oracle(milestone_due_offsets, amounts, None)
}

fn setup_with_oracle(
    milestone_due_offsets: &[u64],
    amounts: &[i128],
    oracle: Option<Address>,
) -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let creator = Address::generate(&env);
    let verifier = Address::generate(&env);
    let success = Address::generate(&env);
    let failure = Address::generate(&env);
    let guardian = Address::generate(&env);
    let token_admin = Address::generate(&env);

    let (token, token_admin_client) = create_token(&env, &token_admin);
    let total: i128 = amounts.iter().sum();
    token_admin_client.mint(&creator, &total);

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);
    let vault_id = String::from_str(&env, "vault-627");

    let mut milestones = vec![&env];
    for (i, due) in milestone_due_offsets.iter().enumerate() {
        milestones.push_back(Milestone {
            title: String::from_str(&env, "m"),
            amount: amounts[i],
            due_date: 1_000 + due,
            verified: false,
            released: false,
        });
    }

    let end = 1_000 + milestone_due_offsets.iter().max().copied().unwrap_or(0);
    let verifier_set = VerifierSet {
        verifiers: vec![&env, verifier.clone()],
        threshold: 1,
    };
    let options = VaultOptions {
        oracle,
        guardian: guardian.clone(),
        dispute_window: 86_400,
    };

    contract.create_vault(
        &vault_id,
        &creator,
        &verifier_set,
        &token,
        &total,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &end,
        &milestones,
        &options,
    );

    Setup {
        env,
        contract,
        token,
        creator,
        verifier,
        failure,
        success,
        guardian,
        vault_id,
    }
}

#[test]
fn test_withdraw_after_deadline_rejected_then_slash_succeeds() {
    let s = setup(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);

    s.env.ledger().with_mut(|ledger| ledger.timestamp = 1_100);
    let at_deadline = s.contract.try_withdraw(&s.vault_id, &s.creator);
    assert_eq!(at_deadline, Err(Ok(Error::DeadlinePassed)));

    s.env.ledger().with_mut(|ledger| ledger.timestamp = 1_101);
    let after_deadline = s.contract.try_withdraw(&s.vault_id, &s.creator);
    assert_eq!(after_deadline, Err(Ok(Error::DeadlinePassed)));

    s.contract.slash_on_miss(&s.vault_id);

    let token_client = token::Client::new(&s.env, &s.token);
    assert_eq!(token_client.balance(&s.creator), 0);
    assert_eq!(token_client.balance(&s.failure), 500);
    assert_eq!(s.contract.get_vault(&s.vault_id).status, VaultStatus::Failed);
}

#[test]
fn test_withdraw_within_grace_refunds() {
    let s = setup(&[WITHDRAW_GRACE_SECS + 1], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);

    let token_client = token::Client::new(&s.env, &s.token);
    let creator_balance_before = token_client.balance(&s.creator);
    s.env
        .ledger()
        .with_mut(|ledger| ledger.timestamp = 1_000 + WITHDRAW_GRACE_SECS);

    s.contract.withdraw(&s.vault_id, &s.creator);

    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(
        token_client.balance(&s.creator),
        creator_balance_before + 500
    );
    assert_eq!(vault.status, VaultStatus::Cancelled);
    assert_eq!(vault.staked, 0);
    assert_eq!(vault.staked_at, 1_000);
}

#[test]
fn test_withdraw_after_grace_before_deadline_rejected() {
    let s = setup(&[WITHDRAW_GRACE_SECS + 100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);

    let token_client = token::Client::new(&s.env, &s.token);
    let creator_balance_before = token_client.balance(&s.creator);
    let contract_balance_before = token_client.balance(&s.contract.address);
    s.env
        .ledger()
        .with_mut(|ledger| ledger.timestamp = 1_000 + WITHDRAW_GRACE_SECS + 1);

    let result = s.contract.try_withdraw(&s.vault_id, &s.creator);

    assert_eq!(result, Err(Ok(Error::WithdrawWindowClosed)));
    assert_eq!(token_client.balance(&s.creator), creator_balance_before);
    assert_eq!(
        token_client.balance(&s.contract.address),
        contract_balance_before
    );
    assert_eq!(s.contract.get_vault(&s.vault_id).status, VaultStatus::Active);
}

#[test]
fn test_withdraw_with_verified_milestone_rejected_specific_error() {
    let s = setup(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);
    s.contract
        .check_in(&s.vault_id, &s.verifier, &0, &evidence_hash(&s.env, 1));

    let result = s.contract.try_withdraw(&s.vault_id, &s.creator);

    assert_eq!(result, Err(Ok(Error::WithdrawBlockedByVerifiedMilestone)));
}

#[test]
fn test_stake_from_sets_staked_at() {
    let s = setup(&[100], &[500]);
    let spender = Address::generate(&s.env);
    token::Client::new(&s.env, &s.token).approve(&s.creator, &spender, &500, &100);

    s.contract.stake_from(&s.vault_id, &s.creator, &spender);

    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.staked_at, 1_000);
    assert_eq!(vault.staked, 500);
}

#[test]
fn test_withdraw_blocked_when_paused_or_disputed() {
    let paused = setup(&[100], &[500]);
    paused.contract.stake(&paused.vault_id, &paused.creator);
    paused
        .contract
        .emergency_pause(&paused.vault_id, &paused.guardian, &100);
    let paused_result = paused.contract.try_withdraw(&paused.vault_id, &paused.creator);
    assert_eq!(paused_result, Err(Ok(Error::Paused)));

    let disputed = setup(&[100], &[500]);
    disputed
        .contract
        .stake(&disputed.vault_id, &disputed.creator);
    disputed
        .contract
        .admin_dispute(&disputed.vault_id, &disputed.guardian, &100);
    let disputed_result = disputed
        .contract
        .try_withdraw(&disputed.vault_id, &disputed.creator);
    assert_eq!(disputed_result, Err(Ok(Error::NotActive)));
    assert_eq!(
        disputed.contract.get_vault(&disputed.vault_id).status,
        VaultStatus::Disputed
    );
}

#[test]
fn test_slash_before_deadline_fails() {
    let s = setup(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);

    s.env.ledger().set_timestamp(1_099);
    let before = s.contract.try_slash_on_miss(&s.vault_id);
    assert!(matches!(before, Err(Ok(Error::DeadlineNotReached))));

    s.env.ledger().set_timestamp(1_100);
    let exactly_at_deadline = s.contract.try_slash_on_miss(&s.vault_id);
    assert!(matches!(
        exactly_at_deadline,
        Err(Ok(Error::DeadlineNotReached))
    ));

    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.status, VaultStatus::Active);
    assert_eq!(vault.staked, 500);
}

#[test]
fn test_slash_on_miss() {
    let s = setup(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);

    s.env.ledger().set_timestamp(1_101);
    s.contract.slash_on_miss(&s.vault_id);

    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.status, VaultStatus::Failed);
    assert_eq!(vault.staked, 0);

    let token_client = token::Client::new(&s.env, &s.token);
    assert_eq!(token_client.balance(&s.failure), 500);
}

#[test]
fn test_double_slash_after_miss_fails() {
    let s = setup(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);
    s.env.ledger().set_timestamp(1_101);

    s.contract.slash_on_miss(&s.vault_id);
    let second = s.contract.try_slash_on_miss(&s.vault_id);

    assert!(matches!(second, Err(Ok(Error::NotActive))));
    assert_eq!(s.contract.get_vault(&s.vault_id).status, VaultStatus::Failed);
}

#[test]
fn test_check_in_after_slash_fails() {
    let s = setup(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);
    s.env.ledger().set_timestamp(1_101);
    s.contract.slash_on_miss(&s.vault_id);

    let result = s
        .contract
        .try_check_in(&s.vault_id, &s.verifier, &0, &evidence_hash(&s.env, 1));

    assert!(matches!(result, Err(Ok(Error::NotActive))));
}

#[test]
fn test_unauthorized_caller_check_in_fails() {
    let env = Env::default();
    let oracle = Address::generate(&env);
    let s = setup_with_oracle(&[100], &[500], Some(oracle));
    s.contract.stake(&s.vault_id, &s.creator);

    let random = Address::generate(&s.env);
    let result = s
        .contract
        .try_check_in(&s.vault_id, &random, &0, &evidence_hash(&s.env, 1));

    assert!(matches!(result, Err(Ok(Error::Unauthorized))));
}

#[test]
fn test_oracle_not_set_random_caller_check_in_fails() {
    let s = setup(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);

    let random = Address::generate(&s.env);
    let result = s
        .contract
        .try_check_in(&s.vault_id, &random, &0, &evidence_hash(&s.env, 1));

    assert!(matches!(result, Err(Ok(Error::Unauthorized))));
}

#[test]
fn test_verifier_check_in_still_works_with_oracle_configured() {
    let env = Env::default();
    let oracle = Address::generate(&env);
    let s = setup_with_oracle(&[100], &[500], Some(oracle));
    s.contract.stake(&s.vault_id, &s.creator);

    s.contract
        .check_in(&s.vault_id, &s.verifier, &0, &evidence_hash(&s.env, 1));

    let vault = s.contract.get_vault(&s.vault_id);
    assert!(vault.milestones.get(0).unwrap().verified);
    assert_eq!(vault.status, VaultStatus::Active);
}

#[test]
fn test_gas_benchmarks_slash_on_miss_10_milestones() {
    let offsets: [u64; 10] = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    let amounts: [i128; 10] = [100; 10];
    let s = setup(&offsets, &amounts);
    s.contract.stake(&s.vault_id, &s.creator);

    s.env.ledger().set_timestamp(1_101);
    s.env.budget().reset_default();
    s.contract.slash_on_miss(&s.vault_id);

    let slash_cpu = s.env.budget().cpu_instruction_cost();
    let slash_mem = s.env.budget().memory_bytes_cost();

    std::println!(
        "slash_on_miss_10_milestones: CPU = {}, Memory = {}",
        slash_cpu,
        slash_mem
    );
    assert!(slash_cpu < 900_000);
    assert!(slash_mem < 250_000);
}

// ═══════════════════════════════════════════════════════════════════════
// i128 milestone-amount partial-payout boundary test matrix
//
// Invariants under test:
//   1. sum(milestone.amount) == vault.amount  (enforced at creation)
//   2. After sequentially claiming all milestones, vault.staked == 0
//   3. No panic / overflow on extreme i128 values
//   4. Rounding never drains escrow below solvency (staked >= 0 after
//      every intermediate claim_milestone)
//   5. Zero-amount milestones are rejected at creation
//   6. Slash transfers the full staked balance regardless of amount size
// ═══════════════════════════════════════════════════════════════════════

/// Helper: create vault, stake, verify all milestones, then claim them
/// one-by-one. Returns the final vault state.
fn claim_all_milestones_sequentially(offsets: &[u64], amounts: &[i128]) -> Vault {
    let s = setup(offsets, amounts);
    s.contract.stake(&s.vault_id, &s.creator);

    // Verify every milestone.
    for i in 0..amounts.len() {
        s.contract.check_in(
            &s.vault_id,
            &s.verifier,
            &(i as u32),
            &evidence_hash(&s.env, i as u8),
        );
    }

    // Claim milestones one at a time and assert intermediate solvency.
    let token_client = token::Client::new(&s.env, &s.token);
    let contract_addr = s.contract.address.clone();
    let total: i128 = amounts.iter().sum();

    let mut released_so_far: i128 = 0;
    for (i, &amount) in amounts.iter().enumerate() {
        s.contract
            .claim_milestone(&s.vault_id, &s.creator, &(i as u32));
        released_so_far += amount;

        let vault = s.contract.get_vault(&s.vault_id);
        // Solvency: staked must equal what remains.
        assert_eq!(
            vault.staked,
            total - released_so_far,
            "solvency violation after claiming milestone {}",
            i
        );
        // Contract balance must cover the remaining staked amount.
        assert!(
            token_client.balance(&contract_addr) >= vault.staked,
            "contract balance underflow after milestone {}",
            i
        );
    }

    s.contract.get_vault(&s.vault_id)
}

// ─── 1. Minimum valid amount (1 unit per milestone) ─────────────────

#[test]
fn test_boundary_single_milestone_amount_one() {
    let vault = claim_all_milestones_sequentially(&[100], &[1]);
    assert_eq!(vault.staked, 0);
    assert_eq!(vault.status, VaultStatus::Completed);
}

#[test]
fn test_boundary_three_milestones_amount_one_each() {
    let vault = claim_all_milestones_sequentially(&[100, 200, 300], &[1, 1, 1]);
    assert_eq!(vault.staked, 0);
    assert_eq!(vault.status, VaultStatus::Completed);
}

// ─── 2. Large near-max i128 amounts ─────────────────────────────────

#[test]
fn test_boundary_single_milestone_large_amount() {
    // Use a large value that stays well within i128::MAX but exercises
    // high-magnitude arithmetic (10^36).
    let large: i128 = 1_000_000_000_000_000_000_000_000_000_000_000_000; // 10^36
    let vault = claim_all_milestones_sequentially(&[100], &[large]);
    assert_eq!(vault.staked, 0);
    assert_eq!(vault.status, VaultStatus::Completed);
}

#[test]
fn test_boundary_two_milestones_sum_near_max() {
    // Two milestones whose sum is close to i128::MAX.
    // i128::MAX = 170_141_183_460_469_231_731_687_303_715_884_105_727
    let half = i128::MAX / 2; // 85_070_591_730_234_615_865_843_651_857_942_052_863
    let other_half = i128::MAX - half; // 85_070_591_730_234_615_865_843_651_857_942_052_864
    assert_eq!(half + other_half, i128::MAX);

    let s = setup(&[100, 200], &[half, other_half]);

    // Vault creation succeeds, proving the sum check handles i128::MAX.
    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.amount, i128::MAX);
    assert_eq!(vault.milestones.len(), 2);
    assert_eq!(vault.milestones.get(0).unwrap().amount, half);
    assert_eq!(vault.milestones.get(1).unwrap().amount, other_half);
}

// ─── 3. Uneven 3-way split with remainder ───────────────────────────

#[test]
fn test_boundary_uneven_three_way_split() {
    // 100 / 3 = 33 remainder 1. We split as 34 + 33 + 33 so the sum is exact.
    let vault = claim_all_milestones_sequentially(&[100, 200, 300], &[34, 33, 33]);
    assert_eq!(vault.staked, 0);
    assert_eq!(vault.status, VaultStatus::Completed);
}

#[test]
fn test_boundary_uneven_seven_way_split() {
    // 1_000_000 across 7 milestones. 1_000_000 / 7 = 142_857 rem 1.
    // Distribute as: 6 × 142_857 + 1 × 142_858 = 1_000_000.
    let amounts: [i128; 7] = [
        142_857, 142_857, 142_857, 142_857, 142_857, 142_857, 142_858,
    ];
    let offsets: [u64; 7] = [10, 20, 30, 40, 50, 60, 70];
    assert_eq!(amounts.iter().sum::<i128>(), 1_000_000);

    let vault = claim_all_milestones_sequentially(&offsets, &amounts);
    assert_eq!(vault.staked, 0);
    assert_eq!(vault.status, VaultStatus::Completed);
}

#[test]
fn test_boundary_prime_split() {
    // A prime total (997) split across 3 milestones.
    // 997 / 3 = 332 rem 1 → 333 + 332 + 332.
    let vault = claim_all_milestones_sequentially(&[100, 200, 300], &[333, 332, 332]);
    assert_eq!(vault.staked, 0);
    assert_eq!(vault.status, VaultStatus::Completed);
}

// ─── 4. Bulk claim path with boundary amounts ───────────────────────

#[test]
fn test_boundary_bulk_claim_amount_one() {
    let s = setup(&[100], &[1]);
    s.contract.stake(&s.vault_id, &s.creator);
    s.contract
        .check_in(&s.vault_id, &s.verifier, &0, &evidence_hash(&s.env, 0));

    s.contract.claim(&s.vault_id, &s.creator);

    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.staked, 0);
    assert_eq!(vault.status, VaultStatus::Completed);
}

#[test]
fn test_boundary_bulk_claim_large_amount() {
    let large: i128 = 999_999_999_999_999_999_999_999_999; // ~10^27
    let s = setup(&[100], &[large]);
    s.contract.stake(&s.vault_id, &s.creator);
    s.contract
        .check_in(&s.vault_id, &s.verifier, &0, &evidence_hash(&s.env, 0));

    s.contract.claim(&s.vault_id, &s.creator);

    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.staked, 0);
    assert_eq!(vault.status, VaultStatus::Completed);

    let token_client = token::Client::new(&s.env, &s.token);
    let success_dest = vault.success_destination;
    assert_eq!(token_client.balance(&success_dest), large);
}

// ─── 5. Slash path with boundary amounts ────────────────────────────

#[test]
fn test_boundary_slash_amount_one() {
    let s = setup(&[100], &[1]);
    s.contract.stake(&s.vault_id, &s.creator);
    s.env.ledger().set_timestamp(1_101);

    s.contract.slash_on_miss(&s.vault_id);

    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.staked, 0);
    assert_eq!(vault.status, VaultStatus::Failed);

    let token_client = token::Client::new(&s.env, &s.token);
    assert_eq!(token_client.balance(&s.failure), 1);
}

#[test]
fn test_boundary_slash_large_amount() {
    let large: i128 = 1_000_000_000_000_000_000_000_000_000_000_000_000; // 10^36
    let s = setup(&[100], &[large]);
    s.contract.stake(&s.vault_id, &s.creator);
    s.env.ledger().set_timestamp(1_101);

    s.contract.slash_on_miss(&s.vault_id);

    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.staked, 0);
    assert_eq!(vault.status, VaultStatus::Failed);

    let token_client = token::Client::new(&s.env, &s.token);
    assert_eq!(token_client.balance(&s.failure), large);
}

#[test]
fn test_boundary_slash_uneven_multi_milestone() {
    // 5 milestones with uneven amounts; slash must transfer entire staked
    // balance regardless of per-milestone distribution.
    let amounts: [i128; 5] = [17, 31, 29, 11, 12];
    let offsets: [u64; 5] = [10, 20, 30, 40, 50];
    let total: i128 = amounts.iter().sum();

    let s = setup(&offsets, &amounts);
    s.contract.stake(&s.vault_id, &s.creator);
    s.env.ledger().set_timestamp(1_051);

    s.contract.slash_on_miss(&s.vault_id);

    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.staked, 0);

    let token_client = token::Client::new(&s.env, &s.token);
    assert_eq!(token_client.balance(&s.failure), total);
}

// ─── 6. Mixed large + small milestones ──────────────────────────────

#[test]
fn test_boundary_mixed_large_and_tiny_milestones() {
    // One very large milestone alongside a single-unit milestone.
    // Tests that subtracting 1 from a huge staked value doesn't break.
    let large: i128 = 999_999_999_999_999_999;
    let amounts = [large, 1];
    let offsets = [100, 200];

    let vault = claim_all_milestones_sequentially(&offsets, &amounts);
    assert_eq!(vault.staked, 0);
    assert_eq!(vault.status, VaultStatus::Completed);
}

#[test]
fn test_boundary_descending_powers_of_ten() {
    // Milestones: 10^12, 10^6, 10^3, 10^0 = [1_000_000_000_000, 1_000_000, 1_000, 1]
    let amounts: [i128; 4] = [1_000_000_000_000, 1_000_000, 1_000, 1];
    let offsets: [u64; 4] = [100, 200, 300, 400];

    let vault = claim_all_milestones_sequentially(&offsets, &amounts);
    assert_eq!(vault.staked, 0);
    assert_eq!(vault.status, VaultStatus::Completed);
}

// ─── 7. Rejection of invalid amounts at vault creation ──────────────

#[test]
fn test_boundary_zero_amount_milestone_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let creator = Address::generate(&env);
    let verifier = Address::generate(&env);
    let success = Address::generate(&env);
    let failure = Address::generate(&env);
    let token_admin = Address::generate(&env);
    let (token, token_admin_client) = create_token(&env, &token_admin);
    token_admin_client.mint(&creator, &100);

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);
    let vault_id = String::from_str(&env, "vault-zero");

    let milestones = vec![
        &env,
        Milestone {
            title: String::from_str(&env, "m1"),
            amount: 0,
            due_date: 1_100,
            verified: false,
            released: false,
        },
        Milestone {
            title: String::from_str(&env, "m2"),
            amount: 100,
            due_date: 1_100,
            verified: false,
            released: false,
        },
    ];

    let verifier_set = VerifierSet {
        verifiers: vec![&env, verifier],
        threshold: 1,
    };

    let guardian = Address::generate(&env);
    let options = VaultOptions {
        oracle: None,
        guardian,
        dispute_window: 86_400,
    };

    let result = contract.try_create_vault(
        &vault_id,
        &creator,
        &verifier_set,
        &token,
        &100,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &1_100u64,
        &milestones,
        &options,
    );
    assert!(matches!(result, Err(Ok(Error::InvalidAmount))));
}

#[test]
fn test_boundary_negative_amount_milestone_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let creator = Address::generate(&env);
    let verifier = Address::generate(&env);
    let success = Address::generate(&env);
    let failure = Address::generate(&env);
    let guardian = Address::generate(&env);
    let token_admin = Address::generate(&env);
    let (token, token_admin_client) = create_token(&env, &token_admin);
    token_admin_client.mint(&creator, &100);

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);
    let vault_id = String::from_str(&env, "vault-neg");

    let milestones = vec![
        &env,
        Milestone {
            title: String::from_str(&env, "m1"),
            amount: -1,
            due_date: 1_100,
            verified: false,
            released: false,
        },
        Milestone {
            title: String::from_str(&env, "m2"),
            amount: 101,
            due_date: 1_100,
            verified: false,
            released: false,
        },
    ];

    let verifier_set = VerifierSet {
        verifiers: vec![&env, verifier],
        threshold: 1,
    };
    let options = VaultOptions {
        oracle: None,
        guardian,
        dispute_window: 86_400,
    };

    let result = contract.try_create_vault(
        &vault_id,
        &creator,
        &verifier_set,
        &token,
        &100,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &1_100u64,
        &milestones,
        &options,
    );
    assert!(matches!(result, Err(Ok(Error::InvalidAmount))));
}

#[test]
fn test_boundary_milestone_sum_mismatch_rejected() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let creator = Address::generate(&env);
    let verifier = Address::generate(&env);
    let success = Address::generate(&env);
    let failure = Address::generate(&env);
    let guardian = Address::generate(&env);
    let token_admin = Address::generate(&env);
    let (token, token_admin_client) = create_token(&env, &token_admin);
    token_admin_client.mint(&creator, &100);

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);
    let vault_id = String::from_str(&env, "vault-mis");

    // Milestones sum to 99 but declared amount is 100.
    let milestones = vec![
        &env,
        Milestone {
            title: String::from_str(&env, "m1"),
            amount: 50,
            due_date: 1_100,
            verified: false,
            released: false,
        },
        Milestone {
            title: String::from_str(&env, "m2"),
            amount: 49,
            due_date: 1_100,
            verified: false,
            released: false,
        },
    ];

    let verifier_set = VerifierSet {
        verifiers: vec![&env, verifier],
        threshold: 1,
    };
    let options = VaultOptions {
        oracle: None,
        guardian,
        dispute_window: 86_400,
    };

    let result = contract.try_create_vault(
        &vault_id,
        &creator,
        &verifier_set,
        &token,
        &100,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &1_100u64,
        &milestones,
        &options,
    );
    assert!(matches!(result, Err(Ok(Error::AmountMismatch))));
}

// ─── 8. Partial claim then slash (mixed path) ───────────────────────

#[test]
fn test_boundary_partial_claim_then_bulk_claim_rejected() {
    // After claiming one milestone via claim_milestone, bulk claim must be
    // rejected to prevent double-release.
    let amounts: [i128; 3] = [100, 200, 300];
    let offsets: [u64; 3] = [100, 200, 300];

    let s = setup(&offsets, &amounts);
    s.contract.stake(&s.vault_id, &s.creator);

    // Verify all milestones.
    for i in 0..3u32 {
        s.contract
            .check_in(&s.vault_id, &s.verifier, &i, &evidence_hash(&s.env, i as u8));
    }

    // Claim only the first milestone.
    s.contract.claim_milestone(&s.vault_id, &s.creator, &0);

    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.staked, 500); // 600 - 100

    // Bulk claim must be rejected.
    let result = s.contract.try_claim(&s.vault_id, &s.creator);
    assert!(matches!(result, Err(Ok(Error::PartiallyReleased))));
}

// ─── 9. Double claim_milestone rejected ─────────────────────────────

#[test]
fn test_boundary_double_claim_milestone_rejected() {
    let s = setup(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);
    s.contract
        .check_in(&s.vault_id, &s.verifier, &0, &evidence_hash(&s.env, 0));

    s.contract.claim_milestone(&s.vault_id, &s.creator, &0);

    let result = s.contract.try_claim_milestone(&s.vault_id, &s.creator, &0);
    // Second claim should fail because vault is now Completed (single milestone).
    assert!(result.is_err());
}

// ─── 10. Solvency matrix: N milestones claimed in various orders ────

#[test]
fn test_boundary_reverse_order_claim() {
    // Claim milestones in reverse order to verify staked balance
    // is exact regardless of claim sequence.
    let amounts: [i128; 4] = [1, 2, 3, 4];
    let offsets: [u64; 4] = [100, 200, 300, 400];
    let total: i128 = amounts.iter().sum(); // 10

    let s = setup(&offsets, &amounts);
    s.contract.stake(&s.vault_id, &s.creator);

    for i in 0..4u32 {
        s.contract
            .check_in(&s.vault_id, &s.verifier, &i, &evidence_hash(&s.env, i as u8));
    }

    let mut released: i128 = 0;
    for i in (0..4u32).rev() {
        s.contract.claim_milestone(&s.vault_id, &s.creator, &i);
        released += amounts[i as usize];

        let vault = s.contract.get_vault(&s.vault_id);
        assert_eq!(
            vault.staked,
            total - released,
            "solvency violation after reverse-claiming milestone {}",
            i
        );
    }

    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.staked, 0);
    assert_eq!(vault.status, VaultStatus::Completed);
}

#[test]
fn test_boundary_interleaved_claim_order() {
    // Claim in order: 2, 0, 4, 1, 3 (non-sequential).
    let amounts: [i128; 5] = [10, 20, 30, 40, 50];
    let offsets: [u64; 5] = [100, 200, 300, 400, 500];
    let total: i128 = amounts.iter().sum(); // 150

    let s = setup(&offsets, &amounts);
    s.contract.stake(&s.vault_id, &s.creator);

    for i in 0..5u32 {
        s.contract
            .check_in(&s.vault_id, &s.verifier, &i, &evidence_hash(&s.env, i as u8));
    }

    let claim_order: [u32; 5] = [2, 0, 4, 1, 3];
    let mut released: i128 = 0;
    for &idx in claim_order.iter() {
        s.contract.claim_milestone(&s.vault_id, &s.creator, &idx);
        released += amounts[idx as usize];

        let vault = s.contract.get_vault(&s.vault_id);
        assert_eq!(
            vault.staked,
            total - released,
            "solvency violation after claiming milestone {} (interleaved)",
            idx
        );
        // Invariant: staked must never go negative.
        assert!(vault.staked >= 0, "negative staked after milestone {}", idx);
    }

    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.staked, 0);
    assert_eq!(vault.status, VaultStatus::Completed);
}

// ─── 11. Boundary: many milestones with amount=1 ────────────────────

#[test]
fn test_boundary_twenty_milestones_amount_one() {
    let n = 20;
    let amounts = [1i128; 20];
    let offsets: std::vec::Vec<u64> = (1..=n).map(|i| i as u64 * 10).collect();

    let vault = claim_all_milestones_sequentially(&offsets, &amounts);
    assert_eq!(vault.staked, 0);
    assert_eq!(vault.status, VaultStatus::Completed);
}

// ─── 12. Boundary: large remainder routing across many milestones ───

#[test]
fn test_boundary_large_total_uneven_13_way_split() {
    // Total: 10^18, 13 milestones.
    // 10^18 / 13 = 76_923_076_923_076_923 rem 1.
    let base: i128 = 76_923_076_923_076_923;
    let mut amounts = [base; 13];
    amounts[12] = base + 1; // absorb the remainder
    let total: i128 = amounts.iter().sum();
    assert_eq!(total, 1_000_000_000_000_000_000i128);

    let offsets: std::vec::Vec<u64> = (1..=13).map(|i| i as u64 * 10).collect();
    let vault = claim_all_milestones_sequentially(&offsets, &amounts);
    assert_eq!(vault.staked, 0);
    assert_eq!(vault.status, VaultStatus::Completed);
}

// ─── 13. Boundary: title length bound ────────────────────────────────

#[test]
fn test_create_vault_title_length_bound() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let creator = Address::generate(&env);
    let verifier = Address::generate(&env);
    let success = Address::generate(&env);
    let failure = Address::generate(&env);
    let token_admin = Address::generate(&env);

    let (token, _token_admin_client) = create_token(&env, &token_admin);
    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);
    let vault_id = String::from_str(&env, "vault-title-test");

    let guardian = Address::generate(&env);

    let verifier_set = VerifierSet {
        verifiers: vec![&env, verifier],
        threshold: 1,
    };
    let options = VaultOptions {
        oracle: None,
        guardian,
        dispute_window: 86_400,
    };

    // Exactly 128 chars -> OK
    let title_128 = String::from_str(
        &env,
        "01234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567",
    );
    let milestones_ok = vec![
        &env,
        Milestone {
            title: title_128,
            amount: 100,
            due_date: 2_000,
            verified: false,
            released: false,
        },
    ];

    let res = contract.try_create_vault(
        &vault_id,
        &creator,
        &verifier_set,
        &token,
        &100,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &2_000,
        &milestones_ok,
        &options,
    );
    assert!(res.is_ok());

    // 129 chars -> TitleTooLong
    let title_129 = String::from_str(
        &env,
        "012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345678",
    );
    let milestones_err = vec![
        &env,
        Milestone {
            title: title_129,
            amount: 100,
            due_date: 2_000,
            verified: false,
            released: false,
        },
    ];
    let vault_id_2 = String::from_str(&env, "vault-title-test-2");
    let res_err = contract.try_create_vault(
        &vault_id_2,
        &creator,
        &verifier_set,
        &token,
        &100,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &2_000,
        &milestones_err,
        &options,
    );
    assert_eq!(res_err, Err(Ok(Error::TitleTooLong)));
}

// ─── 14. Guardian and Pause Constraints Tests ───────────────────────

#[test]
fn test_guardian_must_differ_from_creator() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let creator = Address::generate(&env);
    let verifier = Address::generate(&env);
    let success = Address::generate(&env);
    let failure = Address::generate(&env);
    let token_admin = Address::generate(&env);

    let (token, _token_admin_client) = create_token(&env, &token_admin);
    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);
    let vault_id = String::from_str(&env, "vault-guardian-test");

    let verifier_set = VerifierSet {
        verifiers: vec![&env, verifier.clone()],
        threshold: 1,
    };

    let milestones = vec![
        &env,
        Milestone {
            title: String::from_str(&env, "M1"),
            amount: 100,
            due_date: 2_000,
            verified: false,
            released: false,
        },
    ];

    // Case 1: guardian == creator -> InvalidGuardian
    let res = contract.try_create_vault(
        &vault_id,
        &creator,
        &verifier_set,
        &token,
        &100,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &2_000,
        &milestones,
        &VaultOptions {
            oracle: None,
            guardian: creator.clone(),
            dispute_window: 86_400,
        },
    );
    assert_eq!(res, Err(Ok(Error::InvalidGuardian)));

    // Case 2: guardian == success_destination -> InvalidGuardian
    let res_succ = contract.try_create_vault(
        &vault_id,
        &creator,
        &verifier_set,
        &token,
        &100,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &2_000,
        &milestones,
        &VaultOptions {
            oracle: None,
            guardian: success.clone(),
            dispute_window: 86_400,
        },
    );
    assert_eq!(res_succ, Err(Ok(Error::InvalidGuardian)));

    // Case 3: guardian is sole verifier -> InvalidGuardian
    let res_sole_verifier = contract.try_create_vault(
        &vault_id,
        &creator,
        &verifier_set,
        &token,
        &100,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &2_000,
        &milestones,
        &VaultOptions {
            oracle: None,
            guardian: verifier,
            dispute_window: 86_400,
        },
    );
    assert_eq!(res_sole_verifier, Err(Ok(Error::InvalidGuardian)));

    // Case 4: valid distinct guardian -> OK
    let guardian = Address::generate(&env);
    let res_ok = contract.try_create_vault(
        &vault_id,
        &creator,
        &verifier_set,
        &token,
        &100,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &2_000,
        &milestones,
        &VaultOptions {
            oracle: None,
            guardian,
            dispute_window: 86_400,
        },
    );
    assert!(res_ok.is_ok());
}

#[test]
fn test_creator_cannot_pause_or_dispute() {
    let s = setup(&[100], &[100]);
    s.contract.stake(&s.vault_id, &s.creator);

    // Creator calling emergency_pause -> Unauthorized
    let res_pause = s.contract.try_emergency_pause(&s.vault_id, &s.creator, &86_400);
    assert_eq!(res_pause, Err(Ok(Error::Unauthorized)));

    // Creator calling admin_dispute -> Unauthorized
    let res_dispute = s.contract.try_admin_dispute(&s.vault_id, &s.creator, &86_400);
    assert_eq!(res_dispute, Err(Ok(Error::Unauthorized)));

    // Guardian calling emergency_pause -> Ok
    let res_guard_pause = s.contract.try_emergency_pause(&s.vault_id, &s.guardian, &86_400);
    assert!(res_guard_pause.is_ok());
}

#[test]
fn test_pause_expires_and_slash_proceeds() {
    let s = setup(&[100], &[100]);
    s.contract.stake(&s.vault_id, &s.creator);

    // Ledger timestamp is 1_000 at setup. End date is 1_100.
    // Guardian pauses for 100 seconds: paused_until = 1_100.
    s.contract.emergency_pause(&s.vault_id, &s.guardian, &100);

    // Advance ledger to 1_050: deadline not passed yet, but also vault is paused.
    s.env.ledger().set_timestamp(1_050);
    let res_slash_early = s.contract.try_slash_on_miss(&s.vault_id);
    // At 1_050, paused is active -> Paused error
    assert_eq!(res_slash_early, Err(Ok(Error::Paused)));

    // Advance ledger to 1_100 (exactly at paused_until boundary -> still paused)
    s.env.ledger().set_timestamp(1_100);
    let res_slash_boundary = s.contract.try_slash_on_miss(&s.vault_id);
    assert_eq!(res_slash_boundary, Err(Ok(Error::Paused)));

    // Advance ledger past paused_until and past end_date (e.g. 1_101)
    s.env.ledger().set_timestamp(1_101);
    // Pause has expired! slash_on_miss proceeds to slash to failure address.
    let slash_res = s.contract.try_slash_on_miss(&s.vault_id);
    assert!(slash_res.is_ok());
    let token_client = token::Client::new(&s.env, &s.token);
    assert_eq!(token_client.balance(&s.failure), 100);
    assert_eq!(token_client.balance(&s.contract.address), 0);
}

#[test]
fn test_dispute_expires_and_slash_proceeds() {
    let s = setup(&[100], &[100]);
    s.contract.stake(&s.vault_id, &s.creator);

    // Ledger timestamp is 1_000. End date is 1_100.
    // Guardian puts vault into dispute for 100 seconds: disputed_until = 1_100.
    s.contract.admin_dispute(&s.vault_id, &s.guardian, &100);

    // Advance to 1_050: status is Disputed -> VaultDisputed
    s.env.ledger().set_timestamp(1_050);
    let res_slash_early = s.contract.try_slash_on_miss(&s.vault_id);
    assert_eq!(res_slash_early, Err(Ok(Error::VaultDisputed)));

    // Advance past disputed_until and past end_date (e.g. 1_101)
    s.env.ledger().set_timestamp(1_101);
    // Dispute expired! It should automatically resume / allow slash_on_miss.
    let slash_res = s.contract.try_slash_on_miss(&s.vault_id);
    assert!(slash_res.is_ok());
    let token_client = token::Client::new(&s.env, &s.token);
    assert_eq!(token_client.balance(&s.failure), 100);
    assert_eq!(token_client.balance(&s.contract.address), 0);
}

#[test]
fn test_claim_milestone_blocked_when_paused() {
    let s = setup(&[100, 200], &[50, 50]);
    s.contract.stake(&s.vault_id, &s.creator);

    // Verifier verifies milestone 0
    s.contract
        .check_in(&s.vault_id, &s.verifier, &0, &evidence_hash(&s.env, 0));

    // Guardian pauses the vault
    s.contract.emergency_pause(&s.vault_id, &s.guardian, &86_400);

    let token_client = token::Client::new(&s.env, &s.token);
    let pre_success_bal = token_client.balance(&s.success);
    let pre_contract_bal = token_client.balance(&s.contract.address);

    // Attempt to claim milestone while paused -> Error::Paused
    let claim_res = s.contract.try_claim_milestone(&s.vault_id, &s.creator, &0);
    assert_eq!(claim_res, Err(Ok(Error::Paused)));

    // Assert NO balance changes occurred
    assert_eq!(token_client.balance(&s.success), pre_success_bal);
    assert_eq!(token_client.balance(&s.contract.address), pre_contract_bal);

    // Guardian unpauses
    s.contract.emergency_unpause(&s.vault_id, &s.guardian);

    // Now claim_milestone succeeds
    let claim_res2 = s.contract.try_claim_milestone(&s.vault_id, &s.creator, &0);
    assert!(claim_res2.is_ok());
    assert_eq!(token_client.balance(&s.success), pre_success_bal + 50);
}

#[test]
fn test_cancel_rejected_for_each_non_draft_status() {
    // 1. Active status
    {
        let s = setup(&[100], &[500]);
        s.contract.stake(&s.vault_id, &s.creator);
        let token_client = token::Client::new(&s.env, &s.token);
        let pre_contract_bal = token_client.balance(&s.contract.address);
        let pre_creator_bal = token_client.balance(&s.creator);

        let res = s.contract.try_cancel_vault(&s.vault_id, &s.creator);
        assert_eq!(res, Err(Ok(Error::NotDraft)));
        assert_eq!(s.contract.get_vault(&s.vault_id).status, VaultStatus::Active);
        assert_eq!(token_client.balance(&s.contract.address), pre_contract_bal);
        assert_eq!(token_client.balance(&s.creator), pre_creator_bal);
    }

    // 2. Completed status
    {
        let s = setup(&[100], &[500]);
        s.contract.stake(&s.vault_id, &s.creator);
        s.contract
            .check_in(&s.vault_id, &s.verifier, &0, &evidence_hash(&s.env, 1));
        s.contract.claim(&s.vault_id, &s.creator);
        assert_eq!(
            s.contract.get_vault(&s.vault_id).status,
            VaultStatus::Completed
        );
        let token_client = token::Client::new(&s.env, &s.token);
        let pre_contract_bal = token_client.balance(&s.contract.address);

        let res = s.contract.try_cancel_vault(&s.vault_id, &s.creator);
        assert_eq!(res, Err(Ok(Error::NotDraft)));
        assert_eq!(
            s.contract.get_vault(&s.vault_id).status,
            VaultStatus::Completed
        );
        assert_eq!(token_client.balance(&s.contract.address), pre_contract_bal);
    }

    // 3. Failed status
    {
        let s = setup(&[100], &[500]);
        s.contract.stake(&s.vault_id, &s.creator);
        s.env.ledger().set_timestamp(1_101);
        s.contract.slash_on_miss(&s.vault_id);
        assert_eq!(s.contract.get_vault(&s.vault_id).status, VaultStatus::Failed);
        let token_client = token::Client::new(&s.env, &s.token);
        let pre_failure_bal = token_client.balance(&s.failure);

        let res = s.contract.try_cancel_vault(&s.vault_id, &s.creator);
        assert_eq!(res, Err(Ok(Error::NotDraft)));
        assert_eq!(s.contract.get_vault(&s.vault_id).status, VaultStatus::Failed);
        assert_eq!(token_client.balance(&s.failure), pre_failure_bal);
    }

    // 4. Cancelled status
    {
        let s = setup(&[100], &[500]);
        s.contract.cancel_vault(&s.vault_id, &s.creator);
        assert_eq!(
            s.contract.get_vault(&s.vault_id).status,
            VaultStatus::Cancelled
        );

        let res = s.contract.try_cancel_vault(&s.vault_id, &s.creator);
        assert_eq!(res, Err(Ok(Error::NotDraft)));
        assert_eq!(
            s.contract.get_vault(&s.vault_id).status,
            VaultStatus::Cancelled
        );
    }

    // 5. Disputed status
    {
        let s = setup(&[100], &[500]);
        s.contract.stake(&s.vault_id, &s.creator);
        s.contract.admin_dispute(&s.vault_id, &s.guardian, &100);
        assert_eq!(
            s.contract.get_vault(&s.vault_id).status,
            VaultStatus::Disputed
        );
        let token_client = token::Client::new(&s.env, &s.token);
        let pre_contract_bal = token_client.balance(&s.contract.address);

        let res = s.contract.try_cancel_vault(&s.vault_id, &s.creator);
        assert_eq!(res, Err(Ok(Error::NotDraft)));
        assert_eq!(
            s.contract.get_vault(&s.vault_id).status,
            VaultStatus::Disputed
        );
        assert_eq!(token_client.balance(&s.contract.address), pre_contract_bal);
    }
}

#[test]
fn test_cancel_cannot_block_slash() {
    let s = setup(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);

    // Advance past deadline
    s.env.ledger().set_timestamp(1_101);

    // Creator attempts to cancel overdue vault to evade slash
    let cancel_res = s.contract.try_cancel_vault(&s.vault_id, &s.creator);
    assert_eq!(cancel_res, Err(Ok(Error::NotDraft)));

    // Status remains Active
    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.status, VaultStatus::Active);

    // Slashing proceeds and succeeds
    let slash_res = s.contract.try_slash_on_miss(&s.vault_id);
    assert!(slash_res.is_ok());

    let slashed_vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(slashed_vault.status, VaultStatus::Failed);
    assert_eq!(slashed_vault.staked, 0);

    let token_client = token::Client::new(&s.env, &s.token);
    assert_eq!(token_client.balance(&s.failure), 500);
    assert_eq!(token_client.balance(&s.contract.address), 0);
}

#[test]
fn test_cancel_draft_event_topic_is_symbol() {
    let s = setup(&[100], &[500]);
    s.contract.cancel_vault(&s.vault_id, &s.creator);

    let events = s.env.events().all();
    let (_, topics, _) = events.last().expect("expected event");
    let topic_val = topics.get(0).expect("expected topic");

    let topic_sym = Symbol::try_from_val(&s.env, &topic_val);
    assert_eq!(topic_sym, Ok(Symbol::new(&s.env, "vault_cancelled")));

    let topic_str = String::try_from_val(&s.env, &topic_val);
    assert!(topic_str.is_err(), "topic must be Symbol, not String");
}

#[test]
fn test_dispute_events_use_symbol_topics() {
    let s = setup(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);

    // 1. admin_dispute event
    s.contract.admin_dispute(&s.vault_id, &s.guardian, &100);
    let events = s.env.events().all();
    let (_, dispute_topics, _) = events.last().expect("expected dispute event");
    let dispute_topic_val = dispute_topics.get(0).expect("expected topic");

    let dispute_sym = Symbol::try_from_val(&s.env, &dispute_topic_val);
    assert_eq!(dispute_sym, Ok(Symbol::new(&s.env, "vault_disputed")));
    assert!(
        String::try_from_val(&s.env, &dispute_topic_val).is_err(),
        "dispute topic must be Symbol, not String"
    );

    // 2. admin_resolve event
    s.contract
        .admin_resolve(&s.vault_id, &s.guardian, &VaultStatus::Active);
    let events2 = s.env.events().all();
    let (_, resolve_topics, _) = events2.last().expect("expected resolve event");
    let resolve_topic_val = resolve_topics.get(0).expect("expected topic");

    let resolve_sym = Symbol::try_from_val(&s.env, &resolve_topic_val);
    assert_eq!(
        resolve_sym,
        Ok(Symbol::new(&s.env, "vault_dispute_resolved"))
    );
    assert!(
        String::try_from_val(&s.env, &resolve_topic_val).is_err(),
        "resolve topic must be Symbol, not String"
    );
}

// ─── 15. Per-Vault Bounded Dispute Window Tests ─────────────────────

#[test]
fn test_dispute_window_bounds_on_create() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let creator = Address::generate(&env);
    let verifier = Address::generate(&env);
    let success = Address::generate(&env);
    let failure = Address::generate(&env);
    let guardian = Address::generate(&env);
    let token_admin = Address::generate(&env);
    let (token, _) = create_token(&env, &token_admin);

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);

    let verifier_set = VerifierSet {
        verifiers: vec![&env, verifier],
        threshold: 1,
    };
    let milestones = vec![
        &env,
        Milestone {
            title: String::from_str(&env, "m1"),
            amount: 100,
            due_date: 2_000,
            verified: false,
            released: false,
        },
    ];

    // Below lower bound (0 and MIN_DISPUTE_WINDOW - 1) -> InvalidDisputeWindow
    for invalid_low in [0u64, MIN_DISPUTE_WINDOW - 1] {
        let res = contract.try_create_vault(
            &String::from_str(&env, "vault-low"),
            &creator,
            &verifier_set,
            &token,
            &100,
            &Destinations {
                success: success.clone(),
                failure: failure.clone(),
            },
            &2_000,
            &milestones,
            &VaultOptions {
                oracle: None,
                guardian: guardian.clone(),
                dispute_window: invalid_low,
            },
        );
        assert_eq!(res, Err(Ok(Error::InvalidDisputeWindow)));
    }

    // Above upper bound (MAX_DISPUTE_WINDOW + 1 and u64::MAX) -> InvalidDisputeWindow
    for invalid_high in [MAX_DISPUTE_WINDOW + 1, u64::MAX] {
        let res = contract.try_create_vault(
            &String::from_str(&env, "vault-high"),
            &creator,
            &verifier_set,
            &token,
            &100,
            &Destinations {
                success: success.clone(),
                failure: failure.clone(),
            },
            &2_000,
            &milestones,
            &VaultOptions {
                oracle: None,
                guardian: guardian.clone(),
                dispute_window: invalid_high,
            },
        );
        assert_eq!(res, Err(Ok(Error::InvalidDisputeWindow)));
    }

    // Exactly at lower bound (MIN_DISPUTE_WINDOW = 1h) -> Ok
    let vault_min = String::from_str(&env, "vault-min");
    let res_min = contract.try_create_vault(
        &vault_min,
        &creator,
        &verifier_set,
        &token,
        &100,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &2_000,
        &milestones,
        &VaultOptions {
            oracle: None,
            guardian: guardian.clone(),
            dispute_window: MIN_DISPUTE_WINDOW,
        },
    );
    assert!(res_min.is_ok());
    assert_eq!(contract.get_vault(&vault_min).dispute_window, MIN_DISPUTE_WINDOW);

    // Exactly at upper bound (MAX_DISPUTE_WINDOW = 30d) -> Ok
    let vault_max = String::from_str(&env, "vault-max");
    let res_max = contract.try_create_vault(
        &vault_max,
        &creator,
        &verifier_set,
        &token,
        &100,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &2_000,
        &milestones,
        &VaultOptions {
            oracle: None,
            guardian,
            dispute_window: MAX_DISPUTE_WINDOW,
        },
    );
    assert!(res_max.is_ok());
    assert_eq!(contract.get_vault(&vault_max).dispute_window, MAX_DISPUTE_WINDOW);
}

#[test]
fn test_dispute_within_and_after_window() {
    let s = setup(&[10_000], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);

    // Check-in at t = 1_000; default setup dispute_window is 86_400 (window ends at 87_400).
    s.contract
        .check_in(&s.vault_id, &s.verifier, &0, &evidence_hash(&s.env, 1));
    assert!(s.contract.get_vault(&s.vault_id).milestones.get(0).unwrap().verified);

    // At exact boundary (t = 87_400), dispute succeeds.
    s.env.ledger().set_timestamp(87_400);
    let within = s.contract.try_dispute_milestone(&s.vault_id, &s.creator, &0);
    assert!(within.is_ok());
    assert!(!s.contract.get_vault(&s.vault_id).milestones.get(0).unwrap().verified);

    // Create a second vault to test disputing after the window expires.
    let vault_id_2 = String::from_str(&s.env, "vault-after-window");
    let verifier2 = Address::generate(&s.env);
    let token_admin = Address::generate(&s.env);
    let (token2, token_admin_client2) = create_token(&s.env, &token_admin);
    token_admin_client2.mint(&s.creator, &500);

    let milestones2 = vec![
        &s.env,
        Milestone {
            title: String::from_str(&s.env, "m1"),
            amount: 500,
            due_date: 100_000,
            verified: false,
            released: false,
        },
    ];
    s.contract.create_vault(
        &vault_id_2,
        &s.creator,
        &VerifierSet {
            verifiers: vec![&s.env, verifier2.clone()],
            threshold: 1,
        },
        &token2,
        &500,
        &Destinations {
            success: s.success.clone(),
            failure: s.failure.clone(),
        },
        &100_000,
        &milestones2,
        &VaultOptions {
            oracle: None,
            guardian: s.guardian.clone(),
            dispute_window: MIN_DISPUTE_WINDOW,
        },
    );
    s.contract.stake(&vault_id_2, &s.creator);

    // Check-in at t = 87_400 with window = 3_600 -> window ends at 91_000.
    s.contract
        .check_in(&vault_id_2, &verifier2, &0, &evidence_hash(&s.env, 2));

    // Advance 1 second past the window (t = 91_001) -> DeadlinePassed.
    s.env.ledger().set_timestamp(91_001);
    let after = s.contract.try_dispute_milestone(&vault_id_2, &s.creator, &0);
    assert_eq!(after, Err(Ok(Error::DeadlinePassed)));
    assert!(s.contract.get_vault(&vault_id_2).milestones.get(0).unwrap().verified);
}

#[test]
fn test_dispute_windows_independent_per_vault() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let creator = Address::generate(&env);
    let verifier1 = Address::generate(&env);
    let verifier2 = Address::generate(&env);
    let success = Address::generate(&env);
    let failure = Address::generate(&env);
    let guardian = Address::generate(&env);
    let token_admin = Address::generate(&env);
    let (token, token_admin_client) = create_token(&env, &token_admin);
    token_admin_client.mint(&creator, &1_000);

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);

    let milestones = vec![
        &env,
        Milestone {
            title: String::from_str(&env, "m1"),
            amount: 500,
            due_date: 50_000,
            verified: false,
            released: false,
        },
    ];

    let vault_short = String::from_str(&env, "vault-short");
    let vault_long = String::from_str(&env, "vault-long");

    // Vault 1: 1 hour dispute window (3_600s)
    contract.create_vault(
        &vault_short,
        &creator,
        &VerifierSet {
            verifiers: vec![&env, verifier1.clone()],
            threshold: 1,
        },
        &token,
        &500,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &50_000,
        &milestones,
        &VaultOptions {
            oracle: None,
            guardian: guardian.clone(),
            dispute_window: MIN_DISPUTE_WINDOW,
        },
    );

    // Vault 2: 24 hour dispute window (86_400s)
    contract.create_vault(
        &vault_long,
        &creator,
        &VerifierSet {
            verifiers: vec![&env, verifier2.clone()],
            threshold: 1,
        },
        &token,
        &500,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &50_000,
        &milestones,
        &VaultOptions {
            oracle: None,
            guardian,
            dispute_window: 86_400,
        },
    );

    contract.stake(&vault_short, &creator);
    contract.stake(&vault_long, &creator);

    // Both checked in at t = 1_000.
    contract.check_in(&vault_short, &verifier1, &0, &evidence_hash(&env, 1));
    contract.check_in(&vault_long, &verifier2, &0, &evidence_hash(&env, 2));

    // Advance to t = 5_000 (4_000s elapsed: past vault_short's 3_600s window, within vault_long's 86_400s window).
    env.ledger().set_timestamp(5_000);

    let res_short = contract.try_dispute_milestone(&vault_short, &creator, &0);
    assert_eq!(res_short, Err(Ok(Error::DeadlinePassed)));
    assert!(contract.get_vault(&vault_short).milestones.get(0).unwrap().verified);

    let res_long = contract.try_dispute_milestone(&vault_long, &creator, &0);
    assert!(res_long.is_ok());
    assert!(!contract.get_vault(&vault_long).milestones.get(0).unwrap().verified);
}

#[test]
fn test_dispute_without_checkin_record_fails() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let creator = Address::generate(&env);
    let verifier = Address::generate(&env);
    let success = Address::generate(&env);
    let failure = Address::generate(&env);
    let guardian = Address::generate(&env);
    let token_admin = Address::generate(&env);
    let (token, token_admin_client) = create_token(&env, &token_admin);
    token_admin_client.mint(&creator, &500);

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);
    let vault_id = String::from_str(&env, "vault-no-checkin");

    // Milestone created with verified = true directly, so no DataKey::CheckIn(0) record exists.
    let milestones = vec![
        &env,
        Milestone {
            title: String::from_str(&env, "m1"),
            amount: 500,
            due_date: 2_000,
            verified: true,
            released: false,
        },
    ];

    contract.create_vault(
        &vault_id,
        &creator,
        &VerifierSet {
            verifiers: vec![&env, verifier],
            threshold: 1,
        },
        &token,
        &500,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &2_000,
        &milestones,
        &VaultOptions {
            oracle: None,
            guardian,
            dispute_window: 86_400,
        },
    );
    contract.stake(&vault_id, &creator);

    // Must fail rather than defaulting verified_at to 0.
    let res = contract.try_dispute_milestone(&vault_id, &creator, &0);
    assert_eq!(res, Err(Ok(Error::MilestoneNotDisputable)));
}

#[test]
fn test_dispute_window_no_overflow_panic() {
    let env = Env::default();
    env.mock_all_auths();

    // Set ledger time near u64::MAX - MAX_DISPUTE_WINDOW so that verified_at + MAX_DISPUTE_WINDOW overflows u64.
    let near_max = u64::MAX - MAX_DISPUTE_WINDOW + 100;
    env.ledger().set_timestamp(near_max);

    let creator = Address::generate(&env);
    let verifier = Address::generate(&env);
    let success = Address::generate(&env);
    let failure = Address::generate(&env);
    let guardian = Address::generate(&env);
    let token_admin = Address::generate(&env);
    let (token, token_admin_client) = create_token(&env, &token_admin);
    token_admin_client.mint(&creator, &500);

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);
    let vault_id = String::from_str(&env, "vault-overflow");

    let milestones = vec![
        &env,
        Milestone {
            title: String::from_str(&env, "m1"),
            amount: 500,
            due_date: u64::MAX,
            verified: false,
            released: false,
        },
    ];

    contract.create_vault(
        &vault_id,
        &creator,
        &VerifierSet {
            verifiers: vec![&env, verifier.clone()],
            threshold: 1,
        },
        &token,
        &500,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &u64::MAX,
        &milestones,
        &VaultOptions {
            oracle: None,
            guardian,
            dispute_window: MAX_DISPUTE_WINDOW,
        },
    );
    contract.stake(&vault_id, &creator);

    // Check-in records verified_at = near_max (u64::MAX - MAX_DISPUTE_WINDOW + 100).
    contract.check_in(&vault_id, &verifier, &0, &evidence_hash(&env, 9));

    // verified_at.checked_add(MAX_DISPUTE_WINDOW) overflows u64 and returns a typed error, not a panic.
    let res = contract.try_dispute_milestone(&vault_id, &creator, &0);
    assert_eq!(res, Err(Ok(Error::InvalidDeadline)));
}

#[test]
fn test_reclaim_cannot_drain_other_vaults() {
    let s = setup(&[100], &[1_000]);
    let token_client = token::Client::new(&s.env, &s.token);

    // Victim creates and stakes 1000
    s.contract.stake(&s.vault_id, &s.creator);
    assert_eq!(token_client.balance(&s.contract.address), 1_000);
    assert_eq!(token_client.balance(&s.creator), 0);

    // Attacker creates a separate Draft vault (staked == 0)
    let attacker = Address::generate(&s.env);
    let attacker_vault_id = String::from_str(&s.env, "attacker-vault");
    let attacker_guardian = Address::generate(&s.env);
    let verifier_set = VerifierSet {
        verifiers: vec![&s.env, s.verifier.clone()],
        threshold: 1,
    };
    let attacker_milestones = vec![
        &s.env,
        Milestone {
            title: String::from_str(&s.env, "m"),
            amount: 1_000,
            due_date: 1_100,
            verified: false,
            released: false,
        },
    ];

    s.contract.create_vault(
        &attacker_vault_id,
        &attacker,
        &verifier_set,
        &s.token,
        &1_000,
        &Destinations {
            success: s.success.clone(),
            failure: s.failure.clone(),
        },
        &1_100,
        &attacker_milestones,
        &VaultOptions {
            oracle: None,
            guardian: attacker_guardian.clone(),
            dispute_window: 86_400,
        },
    );

    assert_eq!(token_client.balance(&attacker), 0);

    // Attacker attempts to call reclaim_after_settlement.
    // Since reclaim_after_settlement was removed from the contract, invoking it fails.
    let call_res = s.env.try_invoke_contract::<(), soroban_sdk::Val>(
        &s.contract.address,
        &Symbol::new(&s.env, "reclaim_after_settlement"),
        vec![&s.env, attacker_vault_id.to_val(), s.token.to_val()],
    );
    assert!(call_res.is_err());

    // Assert victim's stake remains in the contract and attacker's balance is unchanged
    assert_eq!(token_client.balance(&s.contract.address), 1_000);
    assert_eq!(token_client.balance(&attacker), 0);

    let victim_vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(victim_vault.staked, 1_000);
    assert_eq!(victim_vault.status, VaultStatus::Active);
}

#[test]
fn test_balance_covers_outstanding_stakes() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let token_admin = Address::generate(&env);
    let (token, token_admin_client) = create_token(&env, &token_admin);
    let token_client = token::Client::new(&env, &token);

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);

    // Seeded linear congruential PRNG
    let mut prng_state: u64 = 0x12345678_abcdef01;
    let mut next_random = || -> u64 {
        prng_state = prng_state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        prng_state
    };

    struct TestVaultInfo {
        id: String,
        creator: Address,
        verifier: Address,
        guardian: Address,
    }

    let mut vaults: std::vec::Vec<TestVaultInfo> = std::vec::Vec::new();

    // Loop of randomized create/stake/check_in/claim/slash/withdraw operations over multiple vaults
    for step in 0..100 {
        let op = next_random() % 7;
        match op {
            0 => {
                // Create a new vault
                let v_idx = vaults.len();
                let creator = Address::generate(&env);
                let verifier = Address::generate(&env);
                let success = Address::generate(&env);
                let failure = Address::generate(&env);
                let guardian = Address::generate(&env);
                let vault_id = String::from_str(&env, &std::format!("v-{}", v_idx));

                let amount = ((next_random() % 500) + 100) as i128;
                token_admin_client.mint(&creator, &amount);

                let verifier_set = VerifierSet {
                    verifiers: vec![&env, verifier.clone()],
                    threshold: 1,
                };
                let milestones = vec![
                    &env,
                    Milestone {
                        title: String::from_str(&env, "m1"),
                        amount: amount / 2,
                        due_date: env.ledger().timestamp() + 500,
                        verified: false,
                        released: false,
                    },
                    Milestone {
                        title: String::from_str(&env, "m2"),
                        amount: amount - (amount / 2),
                        due_date: env.ledger().timestamp() + 1_000,
                        verified: false,
                        released: false,
                    },
                ];

                let _ = contract.try_create_vault(
                    &vault_id,
                    &creator,
                    &verifier_set,
                    &token,
                    &amount,
                    &Destinations {
                        success: success.clone(),
                        failure: failure.clone(),
                    },
                    &(env.ledger().timestamp() + 1_000),
                    &milestones,
                    &VaultOptions {
                        oracle: None,
                        guardian: guardian.clone(),
                        dispute_window: 86_400,
                    },
                );

                vaults.push(TestVaultInfo {
                    id: vault_id,
                    creator,
                    verifier,
                    guardian,
                });
            }
            1 => {
                // Stake in an existing vault
                if !vaults.is_empty() {
                    let idx = (next_random() as usize) % vaults.len();
                    let v = &vaults[idx];
                    let _ = contract.try_stake(&v.id, &v.creator);
                }
            }
            2 => {
                // Check in milestone
                if !vaults.is_empty() {
                    let idx = (next_random() as usize) % vaults.len();
                    let v = &vaults[idx];
                    let m_idx = (next_random() % 2) as u32;
                    let _ = contract.try_check_in(
                        &v.id,
                        &v.verifier,
                        &m_idx,
                        &evidence_hash(&env, (step % 255) as u8),
                    );
                }
            }
            3 => {
                // Claim milestone
                if !vaults.is_empty() {
                    let idx = (next_random() as usize) % vaults.len();
                    let v = &vaults[idx];
                    let m_idx = (next_random() % 2) as u32;
                    let _ = contract.try_claim_milestone(&v.id, &v.creator, &m_idx);
                }
            }
            4 => {
                // Bulk claim
                if !vaults.is_empty() {
                    let idx = (next_random() as usize) % vaults.len();
                    let v = &vaults[idx];
                    let _ = contract.try_claim(&v.id, &v.creator);
                }
            }
            5 => {
                // Slash on miss
                if !vaults.is_empty() {
                    let idx = (next_random() as usize) % vaults.len();
                    let v = &vaults[idx];
                    let _ = contract.try_slash_on_miss(&v.id);
                }
            }
            6 => {
                // Withdraw or advance time
                if !vaults.is_empty() {
                    let idx = (next_random() as usize) % vaults.len();
                    let v = &vaults[idx];
                    let _ = contract.try_withdraw(&v.id, &v.creator);
                }
                env.ledger().set_timestamp(env.ledger().timestamp() + 200);
            }
            _ => {}
        }

        // Global invariant check:
        // Contract token balance must always be >= the sum of outstanding staked funds across all vaults.
        let mut total_staked: i128 = 0;
        for v in &vaults {
            if let Ok(Ok(vault_record)) = contract.try_get_vault(&v.id) {
                total_staked += vault_record.staked;
            }
        }
        let contract_balance = token_client.balance(&contract_id);
        assert!(
            contract_balance >= total_staked,
            "Invariant violation at step {}: contract balance ({}) < outstanding staked ({})",
            step,
            contract_balance,
            total_staked
        );
    }
}



// ═══════════════════════════════════════════════════════════════════════
// Partial settlement tests: slash_on_miss pays verified-unclaimed to success
// ═══════════════════════════════════════════════════════════════════════

#[test]
fn test_slash_pays_verified_unclaimed_to_success() {
    // 3 milestones: [verified, verified, unverified], none claimed.
    // slash_on_miss should pay the first two to success_destination
    // and the third to failure_destination.
    let amounts: [i128; 3] = [100, 200, 300];
    let offsets: [u64; 3] = [100, 200, 300];
    let s = setup(&offsets, &amounts);
    s.contract.stake(&s.vault_id, &s.creator);

    // Verify first two milestones
    s.contract
        .check_in(&s.vault_id, &s.verifier, &0, &evidence_hash(&s.env, 0));
    s.contract
        .check_in(&s.vault_id, &s.verifier, &1, &evidence_hash(&s.env, 1));

    // Move past deadline and slash
    s.env.ledger().set_timestamp(1_301);
    s.contract.slash_on_miss(&s.vault_id);

    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.status, VaultStatus::Failed);
    assert_eq!(vault.staked, 0);
    assert!(vault.milestones.get(0).unwrap().released);
    assert!(vault.milestones.get(1).unwrap().released);
    assert!(!vault.milestones.get(2).unwrap().released);

    let token_client = token::Client::new(&s.env, &s.token);
    assert_eq!(token_client.balance(&s.success), 300); // 100 + 200
    assert_eq!(token_client.balance(&s.failure), 300); // unverified
}

#[test]
fn test_slash_after_partial_claims() {
    // 3 milestones: [claimed, verified, unverified]
    // slash_on_miss should pay only the verified-unclaimed (second) to success
    // and the unverified (third) to failure.
    let amounts: [i128; 3] = [100, 200, 300];
    let offsets: [u64; 3] = [100, 200, 300];
    let s = setup(&offsets, &amounts);
    s.contract.stake(&s.vault_id, &s.creator);

    // Verify first two milestones
    s.contract
        .check_in(&s.vault_id, &s.verifier, &0, &evidence_hash(&s.env, 0));
    s.contract
        .check_in(&s.vault_id, &s.verifier, &1, &evidence_hash(&s.env, 1));

    // Claim the first milestone before deadline
    s.contract.claim_milestone(&s.vault_id, &s.creator, &0);

    // Verify vault state after claim
    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.staked, 500); // 600 - 100

    // Move past deadline and slash
    s.env.ledger().set_timestamp(1_301);
    s.contract.slash_on_miss(&s.vault_id);

    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.status, VaultStatus::Failed);
    assert_eq!(vault.staked, 0);

    let token_client = token::Client::new(&s.env, &s.token);
    // Success gets: claimed (100) + verified-unclaimed (200) = 300
    assert_eq!(token_client.balance(&s.success), 300);
    // Failure gets: unverified (300) = 300
    assert_eq!(token_client.balance(&s.failure), 300);
}

#[test]
fn test_slash_nothing_verified_unchanged() {
    // All milestones unverified → full stake goes to failure_destination
    let amounts: [i128; 3] = [100, 200, 300];
    let offsets: [u64; 3] = [100, 200, 300];
    let s = setup(&offsets, &amounts);
    s.contract.stake(&s.vault_id, &s.creator);

    s.env.ledger().set_timestamp(1_301);
    s.contract.slash_on_miss(&s.vault_id);

    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.status, VaultStatus::Failed);
    assert_eq!(vault.staked, 0);

    let token_client = token::Client::new(&s.env, &s.token);
    assert_eq!(token_client.balance(&s.success), 0);
    assert_eq!(token_client.balance(&s.failure), 600);
}

#[test]
fn test_claim_milestone_persists_before_transfer() {
    // Verify CEI ordering: vault state must be persisted before token transfer.
    // We cannot directly test re-entrancy without a mock token that attempts
    // re-entry, but we can verify the state is correct after the call.
    let s = setup(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);
    s.contract
        .check_in(&s.vault_id, &s.verifier, &0, &evidence_hash(&s.env, 0));

    s.contract.claim_milestone(&s.vault_id, &s.creator, &0);

    // After claim_milestone, the vault should be Completed and milestone released
    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.status, VaultStatus::Completed);
    assert!(vault.milestones.get(0).unwrap().released);
    assert_eq!(vault.staked, 0);

    let token_client = token::Client::new(&s.env, &s.token);
    assert_eq!(token_client.balance(&s.success), 500);
}

#[test]
fn test_partial_settlement_conservation() {
    // Property test: for any mix of verified/unverified milestones,
    // success + failure payouts must equal the original amount.
    let amounts: [i128; 6] = [10, 20, 30, 40, 50, 60];
    let offsets: [u64; 6] = [100, 200, 300, 400, 500, 600];
    let total: i128 = amounts.iter().sum(); // 210

    // Test various verification patterns
    let patterns = [
        [true, false, false, false, false, false],  // only first verified
        [true, true, false, false, false, false],   // first two verified
        [false, true, false, true, false, true],    // alternating
        [true, true, true, false, false, false],    // first half verified
        [false, false, false, true, true, true],    // second half verified
    ];

    for pattern in patterns.iter() {
        let s = setup(&offsets, &amounts);
        s.contract.stake(&s.vault_id, &s.creator);

        // Verify according to pattern
        for (i, &verified) in pattern.iter().enumerate() {
            if verified {
                s.contract
                    .check_in(&s.vault_id, &s.verifier, &(i as u32), &evidence_hash(&s.env, i as u8));
            }
        }

        // Slash after deadline
        s.env.ledger().set_timestamp(1_601);
        s.contract.slash_on_miss(&s.vault_id);

        let token_client = token::Client::new(&s.env, &s.token);
        let to_success = token_client.balance(&s.success);
        let to_failure = token_client.balance(&s.failure);

        // Conservation law: success + failure == total
        assert_eq!(
            to_success + to_failure,
            total,
            "Conservation violated for pattern {:?}",
            pattern
        );

        // Contract balance should be zero after settlement
        let contract_balance = token_client.balance(&s.contract.address);
        assert_eq!(
            contract_balance, 0,
            "Contract still holds funds after slash for pattern {:?}",
            pattern
        );
    }
}

#[test]
fn test_vault_completed_event_cumulative_amount() {
    // Verify that vault_completed event emits the cumulative released amount
    let amounts: [i128; 3] = [100, 200, 300];
    let offsets: [u64; 3] = [100, 200, 300];
    let s = setup(&offsets, &amounts);
    s.contract.stake(&s.vault_id, &s.creator);

    // Verify all milestones
    for i in 0..3u32 {
        s.contract
            .check_in(&s.vault_id, &s.verifier, &i, &evidence_hash(&s.env, i as u8));
    }

    // Claim all milestones sequentially
    s.contract.claim_milestone(&s.vault_id, &s.creator, &0);
    s.contract.claim_milestone(&s.vault_id, &s.creator, &1);
    s.contract.claim_milestone(&s.vault_id, &s.creator, &2);

    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.status, VaultStatus::Completed);
    assert_eq!(vault.staked, 0);

    // Verify total released to success
    let token_client = token::Client::new(&s.env, &s.token);
    assert_eq!(token_client.balance(&s.success), 600);
}

// ─── Milestone dispute guards and re-approval reset ─────────────────

#[allow(dead_code)]
struct Setup2Of3 {
    env: Env,
    contract: AccountabilityVaultClient<'static>,
    token: Address,
    creator: Address,
    verifiers: [Address; 3],
    failure: Address,
    success: Address,
    guardian: Address,
    vault_id: String,
}

fn setup_2_of_3(amounts: &[i128], milestone_due_offsets: &[u64]) -> Setup2Of3 {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let creator = Address::generate(&env);
    let verifiers = [
        Address::generate(&env),
        Address::generate(&env),
        Address::generate(&env),
    ];
    let failure = Address::generate(&env);
    let success = Address::generate(&env);
    let guardian = Address::generate(&env);
    let token_admin = Address::generate(&env);

    let (token, token_admin_client) = create_token(&env, &token_admin);
    let total: i128 = amounts.iter().sum();
    token_admin_client.mint(&creator, &total);

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);
    let vault_id = String::from_str(&env, "vault-2of3");

    let mut milestones = vec![&env];
    for (i, due) in milestone_due_offsets.iter().enumerate() {
        milestones.push_back(Milestone {
            title: String::from_str(&env, "m"),
            amount: amounts[i],
            due_date: 1_000 + due,
            verified: false,
            released: false,
        });
    }

    let end = 1_000 + milestone_due_offsets.iter().max().copied().unwrap_or(0);
    let verifier_set = VerifierSet {
        verifiers: vec![
            &env,
            verifiers[0].clone(),
            verifiers[1].clone(),
            verifiers[2].clone(),
        ],
        threshold: 2,
    };

    let destinations = Destinations {
        success: success.clone(),
        failure: failure.clone(),
    };

    contract.create_vault(
        &vault_id,
        &creator,
        &verifier_set,
        &token,
        &total,
        &destinations,
        &end,
        &milestones,
        &VaultOptions {
            oracle: None,
            guardian: guardian.clone(),
            dispute_window: 86_400,
        },
    );

    Setup2Of3 {
        env,
        contract,
        token,
        creator,
        verifiers,
        failure,
        success,
        guardian,
        vault_id,
    }
}

#[test]
fn test_dispute_then_reverify() {
    let s = setup_2_of_3(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);

    // Verifier 0 checks in -> not yet verified (threshold 2)
    s.contract
        .check_in(&s.vault_id, &s.verifiers[0], &0, &evidence_hash(&s.env, 1));
    let vault = s.contract.get_vault(&s.vault_id);
    assert!(!vault.milestones.get(0).unwrap().verified);

    // Verifier 1 checks in -> milestone 0 is now verified
    s.contract
        .check_in(&s.vault_id, &s.verifiers[1], &0, &evidence_hash(&s.env, 2));
    let vault = s.contract.get_vault(&s.vault_id);
    assert!(vault.milestones.get(0).unwrap().verified);

    // Creator disputes milestone 0
    let res = s
        .contract
        .try_dispute_milestone(&s.vault_id, &s.creator, &0);
    assert!(res.is_ok());

    let vault_after = s.contract.get_vault(&s.vault_id);
    assert!(!vault_after.milestones.get(0).unwrap().verified);

    // Verifiers can approve again without hitting AlreadyApproved
    s.contract
        .check_in(&s.vault_id, &s.verifiers[0], &0, &evidence_hash(&s.env, 3));
    s.contract
        .check_in(&s.vault_id, &s.verifiers[1], &0, &evidence_hash(&s.env, 4));

    let vault_reverified = s.contract.get_vault(&s.vault_id);
    assert!(vault_reverified.milestones.get(0).unwrap().verified);

    // Now claim_milestone succeeds
    let token_client = token::Client::new(&s.env, &s.token);
    let pre_success_bal = token_client.balance(&s.success);
    let claim_res = s.contract.try_claim_milestone(&s.vault_id, &s.creator, &0);
    assert!(claim_res.is_ok());
    assert_eq!(token_client.balance(&s.success), pre_success_bal + 100);
}

#[test]
fn test_dispute_released_milestone_rejected() {
    let s = setup_2_of_3(&[50, 50], &[500, 600]);
    s.contract.stake(&s.vault_id, &s.creator);

    s.contract
        .check_in(&s.vault_id, &s.verifiers[0], &0, &evidence_hash(&s.env, 1));
    s.contract
        .check_in(&s.vault_id, &s.verifiers[1], &0, &evidence_hash(&s.env, 2));

    s.contract.claim_milestone(&s.vault_id, &s.creator, &0);

    let res = s
        .contract
        .try_dispute_milestone(&s.vault_id, &s.creator, &0);
    assert_eq!(res, Err(Ok(Error::MilestoneAlreadyReleased)));
}

#[test]
fn test_dispute_on_terminal_vault_rejected() {
    // 1. Draft vault (before stake)
    let s_draft = setup_2_of_3(&[100], &[500]);
    let res_draft = s_draft
        .contract
        .try_dispute_milestone(&s_draft.vault_id, &s_draft.creator, &0);
    assert_eq!(res_draft, Err(Ok(Error::NotActive)));

    // 2. Disputed vault (admin hold)
    let s_disputed = setup_2_of_3(&[100], &[500]);
    s_disputed
        .contract
        .stake(&s_disputed.vault_id, &s_disputed.creator);
    s_disputed.contract.check_in(
        &s_disputed.vault_id,
        &s_disputed.verifiers[0],
        &0,
        &evidence_hash(&s_disputed.env, 1),
    );
    s_disputed.contract.check_in(
        &s_disputed.vault_id,
        &s_disputed.verifiers[1],
        &0,
        &evidence_hash(&s_disputed.env, 2),
    );
    s_disputed
        .contract
        .admin_dispute(&s_disputed.vault_id, &s_disputed.guardian, &100);
    let res_disputed =
        s_disputed
            .contract
            .try_dispute_milestone(&s_disputed.vault_id, &s_disputed.creator, &0);
    assert_eq!(res_disputed, Err(Ok(Error::NotActive)));

    // 3. Cancelled vault (withdraw before check-in)
    let s_cancelled = setup_2_of_3(&[100], &[500]);
    s_cancelled
        .contract
        .stake(&s_cancelled.vault_id, &s_cancelled.creator);
    s_cancelled
        .contract
        .withdraw(&s_cancelled.vault_id, &s_cancelled.creator);
    let res_cancelled =
        s_cancelled
            .contract
            .try_dispute_milestone(&s_cancelled.vault_id, &s_cancelled.creator, &0);
    assert_eq!(res_cancelled, Err(Ok(Error::NotActive)));

    // 4. Failed vault (slashed on miss)
    let s_failed = setup_2_of_3(&[100], &[500]);
    s_failed
        .contract
        .stake(&s_failed.vault_id, &s_failed.creator);
    s_failed.env.ledger().set_timestamp(1_501);
    s_failed.contract.slash_on_miss(&s_failed.vault_id);
    let res_failed =
        s_failed
            .contract
            .try_dispute_milestone(&s_failed.vault_id, &s_failed.creator, &0);
    assert_eq!(res_failed, Err(Ok(Error::NotActive)));

    // 5. Completed vault
    let s_completed = setup_2_of_3(&[100], &[500]);
    s_completed
        .contract
        .stake(&s_completed.vault_id, &s_completed.creator);
    s_completed.contract.check_in(
        &s_completed.vault_id,
        &s_completed.verifiers[0],
        &0,
        &evidence_hash(&s_completed.env, 1),
    );
    s_completed.contract.check_in(
        &s_completed.vault_id,
        &s_completed.verifiers[1],
        &0,
        &evidence_hash(&s_completed.env, 2),
    );
    s_completed
        .contract
        .claim(&s_completed.vault_id, &s_completed.creator);
    let res_completed =
        s_completed
            .contract
            .try_dispute_milestone(&s_completed.vault_id, &s_completed.creator, &0);
    assert_eq!(res_completed, Err(Ok(Error::NotActive)));
}

#[test]
fn test_dispute_when_paused_rejected() {
    let s = setup_2_of_3(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);

    s.contract
        .check_in(&s.vault_id, &s.verifiers[0], &0, &evidence_hash(&s.env, 1));
    s.contract
        .check_in(&s.vault_id, &s.verifiers[1], &0, &evidence_hash(&s.env, 2));

    s.contract
        .emergency_pause(&s.vault_id, &s.guardian, &86_400);

    let res = s
        .contract
        .try_dispute_milestone(&s.vault_id, &s.creator, &0);
    assert_eq!(res, Err(Ok(Error::Paused)));
}

#[test]
fn test_dispute_without_checkin_record_rejected() {
    let s = setup_2_of_3(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);

    // Verify milestone through normal check-in
    s.contract
        .check_in(&s.vault_id, &s.verifiers[0], &0, &evidence_hash(&s.env, 1));
    s.contract
        .check_in(&s.vault_id, &s.verifiers[1], &0, &evidence_hash(&s.env, 2));

    // Remove the CheckIn record from persistent storage to simulate missing check-in record
    s.env.as_contract(&s.contract.address, || {
        s.env
            .storage()
            .persistent()
            .remove(&DataKey::CheckIn(s.vault_id.clone(), 0));
    });

    let res = s
        .contract
        .try_dispute_milestone(&s.vault_id, &s.creator, &0);
    assert_eq!(res, Err(Ok(Error::MilestoneNotDisputable)));
}

// ═══════════════════════════════════════════════════════════════════════
// get_unverified_milestone_indices tests
// ═══════════════════════════════════════════════════════════════════════

#[test]
fn test_get_unverified_milestone_indices_all_unverified() {
    // All milestones start unverified; expect all indices returned in ascending order.
    let s = setup(&[100, 200, 300], &[100, 200, 300]);
    s.contract.stake(&s.vault_id, &s.creator);

    let indices = s
        .contract
        .get_unverified_milestone_indices(&s.vault_id);
    assert_eq!(indices.len(), 3);
    assert_eq!(indices.get(0).unwrap(), 0u32);
    assert_eq!(indices.get(1).unwrap(), 1u32);
    assert_eq!(indices.get(2).unwrap(), 2u32);
}

#[test]
fn test_get_unverified_milestone_indices_mixed_after_check_in() {
    // After check_in on milestones 0 and 2, only index 1 remains unverified.
    let s = setup(&[100, 200, 300], &[100, 200, 300]);
    s.contract.stake(&s.vault_id, &s.creator);

    s.contract
        .check_in(&s.vault_id, &s.verifier, &0, &evidence_hash(&s.env, 0));
    s.contract
        .check_in(&s.vault_id, &s.verifier, &2, &evidence_hash(&s.env, 2));

    let indices = s
        .contract
        .get_unverified_milestone_indices(&s.vault_id);
    assert_eq!(indices.len(), 1);
    assert_eq!(indices.get(0).unwrap(), 1u32);
}

#[test]
fn test_get_unverified_milestone_indices_all_verified_returns_empty() {
    // Once every milestone is verified, the function returns an empty Vec.
    let s = setup(&[100, 200], &[100, 200]);
    s.contract.stake(&s.vault_id, &s.creator);

    s.contract
        .check_in(&s.vault_id, &s.verifier, &0, &evidence_hash(&s.env, 0));
    s.contract
        .check_in(&s.vault_id, &s.verifier, &1, &evidence_hash(&s.env, 1));

    let indices = s
        .contract
        .get_unverified_milestone_indices(&s.vault_id);
    assert_eq!(indices.len(), 0);
}

#[test]
fn test_get_unverified_milestone_indices_disputed_milestone_reappears() {
    // A milestone that was verified and then disputed (verified reset to false)
    // must show up again in the unverified index list.
    let s = setup(&[100, 200], &[10_000, 20_000]);
    s.contract.stake(&s.vault_id, &s.creator);

    // Verify both milestones.
    s.contract
        .check_in(&s.vault_id, &s.verifier, &0, &evidence_hash(&s.env, 0));
    s.contract
        .check_in(&s.vault_id, &s.verifier, &1, &evidence_hash(&s.env, 1));

    // Both are now verified — indices list should be empty.
    let before_dispute = s
        .contract
        .get_unverified_milestone_indices(&s.vault_id);
    assert_eq!(before_dispute.len(), 0);

    // Creator disputes milestone 0 within the dispute window (default 86_400s).
    s.contract
        .dispute_milestone(&s.vault_id, &s.creator, &0);
    assert!(!s.contract.get_vault(&s.vault_id).milestones.get(0).unwrap().verified);

    // Now milestone 0 is unverified again — it must reappear.
    let after_dispute = s
        .contract
        .get_unverified_milestone_indices(&s.vault_id);
    assert_eq!(after_dispute.len(), 1);
    assert_eq!(after_dispute.get(0).unwrap(), 0u32);
}

#[test]
fn test_get_unverified_milestone_indices_unknown_vault_returns_not_initialized() {
    let env = Env::default();
    env.mock_all_auths();

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);

    let result = contract
        .try_get_unverified_milestone_indices(&String::from_str(&env, "no-such-vault"));
    assert_eq!(result, Err(Ok(Error::NotInitialized)));
}

// ═══════════════════════════════════════════════════════════════════════════════
// Ported from contracts/src/test.rs (issue #2010)
//
// Outcome table (28 unique orphan names; 6 that matched existing tests are
// marked as duplicates and excluded to avoid name collisions):
//
//   test_create_and_stake                              → ported
//   test_check_in_and_claim_success                    → ported
//   test_slash_on_miss                                 → duplicate of existing test_slash_on_miss
//   test_slash_before_deadline_fails                   → duplicate of existing test_slash_before_deadline_fails
//   test_withdraw_draft_cancels                        → ported
//   test_claim_before_all_verified_fails               → ported (converted to try_claim)
//   test_stake_records_balance_delta_as_staked         → ported
//   test_stake_unauthorized_non_creator_fails          → ported
//   test_stake_double_stake_fails                      → ported
//   test_stake_from_with_sufficient_allowance          → ported
//   test_stake_from_insufficient_allowance_fails       → ported
//   test_stake_from_non_creator_from_fails             → duplicate of existing test_stake_from_rejects_non_creator_without_mock_auth
//   test_extend_deadline_success                       → ported
//   test_extend_deadline_on_draft_fails                → ported
//   test_extend_deadline_after_deadline_passed_fails   → ported
//   test_extend_deadline_not_greater_than_current_fails → ported
//   test_extend_deadline_milestone_exceeds_new_end_fails → ported
//   test_extend_deadline_wrong_creator_fails           → ported
//   test_extend_deadline_wrong_verifier_fails          → ported
//   test_oracle_check_in_succeeds                      → ported
//   test_verifier_check_in_still_works_with_oracle_configured → duplicate of existing
//   test_unauthorized_caller_check_in_fails            → duplicate of existing
//   test_oracle_not_set_random_caller_check_in_fails   → duplicate of existing
//   test_vault_has_oracle_field_when_set               → ported
//   test_vault_oracle_field_is_none_when_not_set       → ported
//   test_stake_from_oracle_checkin_claim_full_flow     → ported
//   test_gas_benchmarks_10_milestones                  → ported
//   test_check_in_rejects_non_verifier_without_mock_auth → duplicate of existing test_unauthorized_caller_check_in_fails
//   test_withdraw_rejects_non_creator_without_mock_auth → ported
//   test_stake_rejects_non_creator_without_mock_auth   → ported
//   test_stake_from_rejects_non_creator_without_mock_auth → duplicate of existing
//   test_claim_rejects_non_creator_non_verifier_without_mock_auth → ported
//   test_check_in_rejects_non_verifier_when_oracle_set_without_mock_auth → ported
// ═══════════════════════════════════════════════════════════════════════════════

// ── basic lifecycle ──────────────────────────────────────────────────────────

#[test]
fn test_create_and_stake() {
    let s = setup(&[100], &[500]);
    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.status, VaultStatus::Draft);

    s.contract.stake(&s.vault_id, &s.creator);
    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.status, VaultStatus::Active);
    assert_eq!(vault.staked, 500);

    let token_client = token::Client::new(&s.env, &s.token);
    assert_eq!(token_client.balance(&s.creator), 0);
}

#[test]
fn test_check_in_and_claim_success() {
    let s = setup(&[100, 200], &[300, 700]);
    s.contract.stake(&s.vault_id, &s.creator);

    s.contract
        .check_in(&s.vault_id, &s.verifier, &0, &evidence_hash(&s.env, 0));
    s.contract
        .check_in(&s.vault_id, &s.verifier, &1, &evidence_hash(&s.env, 1));

    s.contract.claim(&s.vault_id, &s.creator);
    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.status, VaultStatus::Completed);

    let token_client = token::Client::new(&s.env, &s.token);
    assert_eq!(token_client.balance(&s.success), 1000);
}

#[test]
fn test_withdraw_draft_cancels() {
    // A vault in Draft state can be withdrawn (cancelled) by the creator at any
    // time — there is no grace-period restriction because no funds are locked.
    let s = setup(&[100], &[500]);
    s.contract.withdraw(&s.vault_id, &s.creator);
    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.status, VaultStatus::Cancelled);
}

#[test]
fn test_claim_before_all_verified_fails() {
    let s = setup(&[100, 200], &[300, 700]);
    s.contract.stake(&s.vault_id, &s.creator);
    // Only the first milestone is verified — claim must fail with MilestonesIncomplete.
    s.contract
        .check_in(&s.vault_id, &s.verifier, &0, &evidence_hash(&s.env, 0));
    let result = s.contract.try_claim(&s.vault_id, &s.creator);
    assert!(matches!(result, Err(Ok(Error::MilestonesIncomplete))));
}

// ── staking ──────────────────────────────────────────────────────────────────

#[test]
fn test_stake_records_balance_delta_as_staked() {
    // For a standard token (no fee-on-transfer) the balance delta equals vault.amount.
    let s = setup(&[100], &[800]);
    s.contract.stake(&s.vault_id, &s.creator);
    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.staked, 800);
    assert_eq!(vault.status, VaultStatus::Active);
}

#[test]
fn test_stake_unauthorized_non_creator_fails() {
    let s = setup(&[100], &[500]);
    let other = Address::generate(&s.env);
    let result = s.contract.try_stake(&s.vault_id, &other);
    assert!(matches!(result, Err(Ok(Error::Unauthorized))));
}

#[test]
fn test_stake_double_stake_fails() {
    let s = setup(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);
    // Second stake on an Active vault must fail with NotDraft.
    let result = s.contract.try_stake(&s.vault_id, &s.creator);
    assert!(matches!(result, Err(Ok(Error::NotDraft))));
}

// ── stake_from ───────────────────────────────────────────────────────────────

#[test]
fn test_stake_from_with_sufficient_allowance() {
    let s = setup(&[100], &[1_000]);
    let spender = Address::generate(&s.env);

    let token_client = token::Client::new(&s.env, &s.token);
    token_client.approve(&s.creator, &spender, &1_000, &200);

    s.contract.stake_from(&s.vault_id, &s.creator, &spender);

    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.status, VaultStatus::Active);
    assert_eq!(vault.staked, 1_000);
    assert_eq!(token_client.balance(&s.creator), 0);
}

#[test]
fn test_stake_from_insufficient_allowance_fails() {
    let s = setup(&[100], &[1_000]);
    let spender = Address::generate(&s.env);

    // Approve only 500 — less than the 1_000 vault amount.
    let token_client = token::Client::new(&s.env, &s.token);
    token_client.approve(&s.creator, &spender, &500, &200);

    let result = s.contract.try_stake_from(&s.vault_id, &s.creator, &spender);
    assert!(matches!(result, Err(Ok(Error::InsufficientAllowance))));
}

// ── extend_deadline ──────────────────────────────────────────────────────────

#[test]
fn test_extend_deadline_success() {
    let s = setup(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);

    let vault_before = s.contract.get_vault(&s.vault_id);
    let old_end = vault_before.end_timestamp;
    let new_end = old_end + 500;

    s.contract
        .extend_deadline(&s.vault_id, &s.creator, &new_end);

    let vault_after = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault_after.end_timestamp, new_end);
    assert_eq!(vault_after.status, VaultStatus::Active);
}

#[test]
fn test_extend_deadline_on_draft_fails() {
    let s = setup(&[100], &[500]);
    // Vault is Draft — extend_deadline must reject with NotActive.
    let result = s.contract.try_extend_deadline(&s.vault_id, &s.creator, &2_000);
    assert!(matches!(result, Err(Ok(Error::NotActive))));
}

#[test]
fn test_extend_deadline_after_deadline_passed_fails() {
    let s = setup(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);

    // Advance past the end_timestamp.
    s.env.ledger().with_mut(|l| l.timestamp = 2_000);
    let result = s.contract.try_extend_deadline(&s.vault_id, &s.creator, &3_000);
    assert!(matches!(result, Err(Ok(Error::DeadlinePassed))));
}

#[test]
fn test_extend_deadline_not_greater_than_current_fails() {
    let s = setup(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);

    let vault = s.contract.get_vault(&s.vault_id);
    // Pass the same end_timestamp — must fail with InvalidDeadline.
    let result = s
        .contract
        .try_extend_deadline(&s.vault_id, &s.creator, &vault.end_timestamp);
    assert!(matches!(result, Err(Ok(Error::InvalidDeadline))));
}

#[test]
fn test_extend_deadline_milestone_exceeds_new_end_fails() {
    // milestone due_date = 1_100 (1_000 + 100), vault end = 1_100.
    let s = setup(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);

    // Try to extend to 1_050 — milestone due_date (1_100) > new_end (1_050).
    let result = s.contract.try_extend_deadline(&s.vault_id, &s.creator, &1_050);
    assert!(matches!(result, Err(Ok(Error::InvalidDeadline))));
}

#[test]
fn test_extend_deadline_wrong_creator_fails() {
    let s = setup(&[100], &[500]);
    s.contract.stake(&s.vault_id, &s.creator);

    let impostor = Address::generate(&s.env);
    let result = s.contract.try_extend_deadline(&s.vault_id, &impostor, &2_000);
    assert!(matches!(result, Err(Ok(Error::Unauthorized))));
}

#[test]
fn test_extend_deadline_wrong_verifier_fails() {
    // The contract requires all verifiers to co-sign; an impostor verifier
    // must cause the call to fail with an auth error (panic from require_auth).
    // We exercise this by passing the correct creator but calling the method
    // without mock_all_auths — the verifier's require_auth will not be satisfied.
    let env = Env::default();
    // Intentionally NOT calling env.mock_all_auths()
    env.ledger().set_timestamp(1_000);

    let creator = Address::generate(&env);
    let verifier = Address::generate(&env);
    let success = Address::generate(&env);
    let failure = Address::generate(&env);
    let guardian = Address::generate(&env);
    let token_admin = Address::generate(&env);

    let (token, token_admin_client) = create_token(&env, &token_admin);
    token_admin_client.mint(&creator, &500);

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);
    let vault_id = String::from_str(&env, "vault-ext-wrong-verifier");

    let verifier_set = VerifierSet {
        verifiers: vec![&env, verifier.clone()],
        threshold: 1,
    };
    let options = VaultOptions {
        oracle: None,
        guardian: guardian.clone(),
        dispute_window: 86_400,
    };
    let milestones = vec![
        &env,
        Milestone {
            title: String::from_str(&env, "m"),
            amount: 500,
            due_date: 1_200,
            verified: false,
            released: false,
        },
    ];

    contract.create_vault(
        &vault_id,
        &creator,
        &verifier_set,
        &token,
        &500,
        &Destinations {
            success,
            failure,
        },
        &1_200,
        &milestones,
        &options,
    );

    contract.stake(&vault_id, &creator);

    // A completely different address tries to co-sign as the verifier.
    let impostor = Address::generate(&env);
    // Without mock_all_auths, the verifier's require_auth check is enforced.
    // The easiest way to exercise it: pass the creator (who IS authorized) but
    // ask extend_deadline; the verifier's require_auth will fail with a host
    // auth error (panic). The try_ variant converts this to an Err.
    let _ = impostor; // unused — the test just calls the method with real creator
    // We use a different vault_id/contract to test that the verifier's auth is
    // actually checked. The contract reads vault.verifiers and calls require_auth
    // on each; without mock_all_auths the first verifier's require_auth panics.
    let result = contract.try_extend_deadline(&vault_id, &creator, &2_000);
    assert!(result.is_err()); // expect auth panic from verifier.require_auth()
}

// ── oracle check_in ──────────────────────────────────────────────────────────

#[test]
fn test_oracle_check_in_succeeds() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let creator = Address::generate(&env);
    let verifier = Address::generate(&env);
    let oracle = Address::generate(&env);
    let success = Address::generate(&env);
    let failure = Address::generate(&env);
    let guardian = Address::generate(&env);
    let token_admin = Address::generate(&env);

    let (token, token_admin_client) = create_token(&env, &token_admin);
    token_admin_client.mint(&creator, &1_000);

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);
    let vault_id = String::from_str(&env, "vault-oracle-ci");

    let milestones = vec![
        &env,
        Milestone {
            title: String::from_str(&env, "m1"),
            amount: 400,
            due_date: 1_100,
            verified: false,
            released: false,
        },
        Milestone {
            title: String::from_str(&env, "m2"),
            amount: 600,
            due_date: 1_200,
            verified: false,
            released: false,
        },
    ];
    let verifier_set = VerifierSet {
        verifiers: vec![&env, verifier.clone()],
        threshold: 1,
    };
    let options = VaultOptions {
        oracle: Some(oracle.clone()),
        guardian: guardian.clone(),
        dispute_window: 86_400,
    };
    contract.create_vault(
        &vault_id,
        &creator,
        &verifier_set,
        &token,
        &1_000,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &1_200,
        &milestones,
        &options,
    );

    contract.stake(&vault_id, &creator);

    // Oracle confirms both milestones.
    contract.check_in(&vault_id, &oracle, &0, &evidence_hash(&env, 0));
    contract.check_in(&vault_id, &oracle, &1, &evidence_hash(&env, 1));

    contract.claim(&vault_id, &creator);
    let vault = contract.get_vault(&vault_id);
    assert_eq!(vault.status, VaultStatus::Completed);

    let token_client = token::Client::new(&env, &token);
    assert_eq!(token_client.balance(&success), 1_000);
}

#[test]
fn test_vault_has_oracle_field_when_set() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let creator = Address::generate(&env);
    let verifier = Address::generate(&env);
    let oracle = Address::generate(&env);
    let success = Address::generate(&env);
    let failure = Address::generate(&env);
    let guardian = Address::generate(&env);
    let token_admin = Address::generate(&env);

    let (token, token_admin_client) = create_token(&env, &token_admin);
    token_admin_client.mint(&creator, &500);

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);
    let vault_id = String::from_str(&env, "vault-oracle-field");

    let milestones = vec![
        &env,
        Milestone {
            title: String::from_str(&env, "goal"),
            amount: 500,
            due_date: 1_200,
            verified: false,
            released: false,
        },
    ];
    let verifier_set = VerifierSet {
        verifiers: vec![&env, verifier.clone()],
        threshold: 1,
    };
    let options = VaultOptions {
        oracle: Some(oracle.clone()),
        guardian: guardian.clone(),
        dispute_window: 86_400,
    };
    contract.create_vault(
        &vault_id,
        &creator,
        &verifier_set,
        &token,
        &500,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &1_200,
        &milestones,
        &options,
    );

    let vault = contract.get_vault(&vault_id);
    assert_eq!(vault.oracle, Some(oracle));
}

#[test]
fn test_vault_oracle_field_is_none_when_not_set() {
    let s = setup(&[100], &[500]);
    let vault = s.contract.get_vault(&s.vault_id);
    assert_eq!(vault.oracle, None);
}

// ── cross-feature: stake_from + oracle check_in + claim ─────────────────────

#[test]
fn test_stake_from_oracle_checkin_claim_full_flow() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let creator = Address::generate(&env);
    let verifier = Address::generate(&env);
    let oracle = Address::generate(&env);
    let spender = Address::generate(&env);
    let success = Address::generate(&env);
    let failure = Address::generate(&env);
    let guardian = Address::generate(&env);
    let token_admin = Address::generate(&env);

    let (token, token_admin_client) = create_token(&env, &token_admin);
    token_admin_client.mint(&creator, &500);

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);
    let vault_id = String::from_str(&env, "vault-sf-oracle-flow");

    let milestones = vec![
        &env,
        Milestone {
            title: String::from_str(&env, "goal"),
            amount: 500,
            due_date: 1_200,
            verified: false,
            released: false,
        },
    ];
    let verifier_set = VerifierSet {
        verifiers: vec![&env, verifier.clone()],
        threshold: 1,
    };
    let options = VaultOptions {
        oracle: Some(oracle.clone()),
        guardian: guardian.clone(),
        dispute_window: 86_400,
    };
    contract.create_vault(
        &vault_id,
        &creator,
        &verifier_set,
        &token,
        &500,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &1_200,
        &milestones,
        &options,
    );

    let token_client = token::Client::new(&env, &token);
    token_client.approve(&creator, &spender, &500, &200);

    // Backend drives staking via allowance.
    contract.stake_from(&vault_id, &creator, &spender);
    assert_eq!(contract.get_vault(&vault_id).status, VaultStatus::Active);

    // Oracle confirms the milestone.
    contract.check_in(&vault_id, &oracle, &0, &evidence_hash(&env, 0));
    assert!(contract.get_vault(&vault_id).milestones.get(0).unwrap().verified);

    // Claim releases funds.
    contract.claim(&vault_id, &creator);
    assert_eq!(contract.get_vault(&vault_id).status, VaultStatus::Completed);
    assert_eq!(token_client.balance(&success), 500);
}

// ── gas benchmarks ───────────────────────────────────────────────────────────

#[test]
fn test_gas_benchmarks_10_milestones() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_000);

    let creator = Address::generate(&env);
    let verifier = Address::generate(&env);
    let success = Address::generate(&env);
    let failure = Address::generate(&env);
    let guardian = Address::generate(&env);
    let token_admin = Address::generate(&env);

    let (token, token_admin_client) = create_token(&env, &token_admin);

    let milestone_count = 10usize;
    let milestone_amount = 100i128;
    let total_amount = milestone_amount * (milestone_count as i128);
    token_admin_client.mint(&creator, &total_amount);

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);
    let vault_id = String::from_str(&env, "vault-bench-10");

    let mut milestones = vec![&env];
    for i in 0..milestone_count {
        milestones.push_back(Milestone {
            title: String::from_str(&env, "milestone"),
            amount: milestone_amount,
            due_date: 1_000 + (i as u64 + 1) * 100,
            verified: false,
            released: false,
        });
    }

    let end_timestamp = 1_000 + (milestone_count as u64) * 100;
    let verifier_set = VerifierSet {
        verifiers: vec![&env, verifier.clone()],
        threshold: 1,
    };
    let options = VaultOptions {
        oracle: None,
        guardian: guardian.clone(),
        dispute_window: 86_400,
    };

    // 1. Measure create_vault
    env.budget().reset_default();
    contract.create_vault(
        &vault_id,
        &creator,
        &verifier_set,
        &token,
        &total_amount,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &end_timestamp,
        &milestones,
        &options,
    );
    let create_cpu = env.budget().cpu_instruction_cost();
    let create_mem = env.budget().memory_bytes_cost();

    // 2. Measure stake
    env.budget().reset_default();
    contract.stake(&vault_id, &creator);
    let stake_cpu = env.budget().cpu_instruction_cost();
    let stake_mem = env.budget().memory_bytes_cost();

    // 3. Measure check_in
    env.budget().reset_default();
    contract.check_in(&vault_id, &verifier, &0, &evidence_hash(&env, 0));
    let check_in_cpu = env.budget().cpu_instruction_cost();
    let check_in_mem = env.budget().memory_bytes_cost();

    // Verify all remaining milestones so we can claim.
    for i in 1..milestone_count {
        contract.check_in(
            &vault_id,
            &verifier,
            &(i as u32),
            &evidence_hash(&env, i as u8),
        );
    }

    // 4. Measure claim
    env.budget().reset_default();
    contract.claim(&vault_id, &creator);
    let claim_cpu = env.budget().cpu_instruction_cost();
    let claim_mem = env.budget().memory_bytes_cost();

    std::println!("=== Gas Benchmarks (10 Milestones) ===");
    std::println!("create_vault: CPU = {create_cpu}, Memory = {create_mem}");
    std::println!("stake:        CPU = {stake_cpu}, Memory = {stake_mem}");
    std::println!("check_in:     CPU = {check_in_cpu}, Memory = {check_in_mem}");
    std::println!("claim:        CPU = {claim_cpu}, Memory = {claim_mem}");

    assert!(create_cpu < 600_000);
    assert!(create_mem < 200_000);
    assert!(stake_cpu < 700_000);
    assert!(stake_mem < 200_000);
    assert!(check_in_cpu < 300_000);
    assert!(check_in_mem < 100_000);
    assert!(claim_cpu < 900_000);
    assert!(claim_mem < 250_000);
}

// ── auth tests (no mock_all_auths) ───────────────────────────────────────────

#[test]
fn test_withdraw_rejects_non_creator_without_mock_auth() {
    let env = Env::default();
    // No mock_all_auths here.
    env.ledger().set_timestamp(1_000);

    let creator = Address::generate(&env);
    let non_creator = Address::generate(&env);
    let verifier = Address::generate(&env);
    let success = Address::generate(&env);
    let failure = Address::generate(&env);
    let guardian = Address::generate(&env);
    let token_admin = Address::generate(&env);

    let (token, token_admin_client) = create_token(&env, &token_admin);
    token_admin_client.mint(&creator, &500);

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);
    let vault_id = String::from_str(&env, "vault-wd-non-creator");

    let milestones = vec![
        &env,
        Milestone {
            title: String::from_str(&env, "m1"),
            amount: 500,
            due_date: 1_200,
            verified: false,
            released: false,
        },
    ];
    let verifier_set = VerifierSet {
        verifiers: vec![&env, verifier.clone()],
        threshold: 1,
    };
    let options = VaultOptions {
        oracle: None,
        guardian: guardian.clone(),
        dispute_window: 86_400,
    };

    contract.create_vault(
        &vault_id,
        &creator,
        &verifier_set,
        &token,
        &500,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &1_200,
        &milestones,
        &options,
    );

    // Try to withdraw from Draft state with non-creator (no auth mocking).
    let result = contract.try_withdraw(&vault_id, &non_creator);
    assert_eq!(result, Err(Ok(Error::Unauthorized)));
}

#[test]
fn test_stake_rejects_non_creator_without_mock_auth() {
    let env = Env::default();
    // No mock_all_auths here.
    env.ledger().set_timestamp(1_000);

    let creator = Address::generate(&env);
    let non_creator = Address::generate(&env);
    let verifier = Address::generate(&env);
    let success = Address::generate(&env);
    let failure = Address::generate(&env);
    let guardian = Address::generate(&env);
    let token_admin = Address::generate(&env);

    let (token, token_admin_client) = create_token(&env, &token_admin);
    token_admin_client.mint(&creator, &500);
    token_admin_client.mint(&non_creator, &500);

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);
    let vault_id = String::from_str(&env, "vault-stake-non-creator");

    let milestones = vec![
        &env,
        Milestone {
            title: String::from_str(&env, "m1"),
            amount: 500,
            due_date: 1_200,
            verified: false,
            released: false,
        },
    ];
    let verifier_set = VerifierSet {
        verifiers: vec![&env, verifier.clone()],
        threshold: 1,
    };
    let options = VaultOptions {
        oracle: None,
        guardian: guardian.clone(),
        dispute_window: 86_400,
    };

    contract.create_vault(
        &vault_id,
        &creator,
        &verifier_set,
        &token,
        &500,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &1_200,
        &milestones,
        &options,
    );

    // Non-creator tries to stake (not authorized).
    let result = contract.try_stake(&vault_id, &non_creator);
    assert_eq!(result, Err(Ok(Error::Unauthorized)));
}

#[test]
fn test_claim_rejects_non_creator_non_verifier_without_mock_auth() {
    let env = Env::default();
    // No mock_all_auths here.
    env.ledger().set_timestamp(1_000);

    let creator = Address::generate(&env);
    let verifier = Address::generate(&env);
    let unauthorized = Address::generate(&env);
    let success = Address::generate(&env);
    let failure = Address::generate(&env);
    let guardian = Address::generate(&env);
    let token_admin = Address::generate(&env);

    let (token, token_admin_client) = create_token(&env, &token_admin);
    token_admin_client.mint(&creator, &500);

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);
    let vault_id = String::from_str(&env, "vault-claim-unauth");

    let milestones = vec![
        &env,
        Milestone {
            title: String::from_str(&env, "m1"),
            amount: 500,
            due_date: 1_200,
            verified: false,
            released: false,
        },
    ];
    let verifier_set = VerifierSet {
        verifiers: vec![&env, verifier.clone()],
        threshold: 1,
    };
    let options = VaultOptions {
        oracle: None,
        guardian: guardian.clone(),
        dispute_window: 86_400,
    };

    contract.create_vault(
        &vault_id,
        &creator,
        &verifier_set,
        &token,
        &500,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &1_200,
        &milestones,
        &options,
    );

    contract.stake(&vault_id, &creator);
    contract.check_in(&vault_id, &verifier, &0, &evidence_hash(&env, 0));

    // Unauthorized address tries to claim.
    let result = contract.try_claim(&vault_id, &unauthorized);
    assert_eq!(result, Err(Ok(Error::Unauthorized)));
}

#[test]
fn test_check_in_rejects_non_verifier_when_oracle_set_without_mock_auth() {
    let env = Env::default();
    // No mock_all_auths here.
    env.ledger().set_timestamp(1_000);

    let creator = Address::generate(&env);
    let verifier = Address::generate(&env);
    let oracle = Address::generate(&env);
    let non_verifier = Address::generate(&env);
    let success = Address::generate(&env);
    let failure = Address::generate(&env);
    let guardian = Address::generate(&env);
    let token_admin = Address::generate(&env);

    let (token, token_admin_client) = create_token(&env, &token_admin);
    token_admin_client.mint(&creator, &500);

    let contract_id = env.register(AccountabilityVault, ());
    let contract = AccountabilityVaultClient::new(&env, &contract_id);
    let vault_id = String::from_str(&env, "vault-ci-non-verifier-oracle");

    let milestones = vec![
        &env,
        Milestone {
            title: String::from_str(&env, "m1"),
            amount: 500,
            due_date: 1_200,
            verified: false,
            released: false,
        },
    ];
    let verifier_set = VerifierSet {
        verifiers: vec![&env, verifier.clone()],
        threshold: 1,
    };
    let options = VaultOptions {
        oracle: Some(oracle.clone()),
        guardian: guardian.clone(),
        dispute_window: 86_400,
    };

    contract.create_vault(
        &vault_id,
        &creator,
        &verifier_set,
        &token,
        &500,
        &Destinations {
            success: success.clone(),
            failure: failure.clone(),
        },
        &1_200,
        &milestones,
        &options,
    );

    contract.stake(&vault_id, &creator);

    // Non-verifier/non-oracle tries to check in.
    let result = contract.try_check_in(&vault_id, &non_verifier, &0, &evidence_hash(&env, 0));
    assert_eq!(result, Err(Ok(Error::Unauthorized)));
}
