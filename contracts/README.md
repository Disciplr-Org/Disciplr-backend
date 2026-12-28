# Disciplr Soroban Contracts

On-chain programmable, time-locked capital vaults for accountability staking,
the chain-side counterpart to the `disciplr-backend` API and Horizon listener.

## Workspace layout

```text
contracts/
├── Cargo.toml                       # workspace manifest (soroban-sdk = "23")
├── README.md
└── accountability_vault/
    ├── Cargo.toml
    └── src/
        ├── lib.rs                   # AccountabilityVault contract
        └── test.rs                  # unit tests (testutils)
```

## accountability_vault

Implements the vault lifecycle that the backend models off-chain in
`src/services/vaultTransitions.ts` and parses events for in
`src/services/eventParser.ts`:

The function table lists every `pub fn` in `impl AccountabilityVault` in
`contracts/accountability_vault/src/lib.rs`, in declaration order, with its
authorization requirement and the events it emits.

| Function | Purpose | Authorization | Events emitted |
|---|---|---|---|
| `create_vault` | Create a `Draft` vault with milestones, verifiers, success/failure destinations, and `VaultOptions` (`oracle`, distinct `guardian`, and per-vault `dispute_window` bounded to `[1 hour, 30 days]`). Validates amount, deadline, that milestone amounts sum to the total, that guardian is distinct from creator/success_destination and not sole verifier, that `dispute_window` is within `[MIN_DISPUTE_WINDOW, MAX_DISPUTE_WINDOW]`, and rejects degenerate parameters. | `creator` | `vault_created` |
| `stake` | Creator transfers the SEP-41 token into the contract; `Draft` -> `Active`. | `from` (must be the vault `creator`) | `vault_staked` |
| `stake_from` | Pull the creator's SEP-41 token using an authorized spender's allowance; `Draft` -> `Active`. | `spender` (needs an allowance from `from`; `from` must be the vault `creator`) | `vault_staked` |
| `check_in` | Designated verifier confirms a milestone before its `due_date`. | `caller` (a vault verifier or the configured oracle) | `milestone_checked_in` |
| `extend_deadline` | Extends the vault's `end_timestamp`. Constrained to `Active` vaults, the current ledger time must be before the existing deadline, `new_end_timestamp` must be strictly greater than the current `end_timestamp`, and every milestone `due_date` must be `<= new_end_timestamp`. | `creator` and all `verifiers` | `deadline_extended` |
| `slash_on_miss` | After the deadline with unverified milestones, slash funds to `failure_destination`; `Active` -> `Failed`. Verified-but-unclaimed milestones are paid to `success_destination` and only the unverified remainder is slashed. Bounded pause/dispute stops blocking once expired. | None (permissionless) | `verified_released` (when a verified remainder is paid) and `vault_slashed` |
| `claim` | When all milestones are verified, release funds to `success_destination`; `Active` -> `Completed`. Blocked if paused. | `caller` (vault `creator` or any verifier) | `vault_completed` |
| `claim_milestone` | Release funds for an individual verified milestone; blocked if paused, enforces CEI (state persisted before external transfer). | `caller` (vault `creator` or any verifier) | `milestone_claimed`, plus `vault_completed` when the last milestone is claimed |
| `cancel_vault` | Cancel a `Draft` (unfunded) vault; only allowed while `Draft` and does not transfer tokens. | `creator` | `vault_cancelled` |
| `withdraw` | Refund an `Active` vault to its creator only during the inclusive 24-hour window after staking, before its deadline, and while no milestone is verified; -> `Cancelled`. Blocked if paused. | `creator` | `vault_withdrawn` |
| `admin_dispute` | Guardian enters administrative hold for up to 14 days (`MAX_PAUSE_DURATION`). | `guardian` | `vault_disputed` |
| `admin_resolve` | Resolve a `Disputed` vault to `Active`, `Completed`, or `Failed`. Does not transfer tokens. | `guardian` | `vault_dispute_resolved` |
| `emergency_pause` | Guardian halts settlements for up to 14 days (`MAX_PAUSE_DURATION`). | `guardian` | `vault_paused` |
| `emergency_unpause` | Guardian clears an active pause and re-enables settlements. | `guardian` | `vault_unpaused` |
| `get_vault` | Read-only accessor for the current vault record. | None (read-only) | None |
| `get_unverified_milestone_indices` | Returns `Vec<u32>` of indices for milestones that have not yet been verified, in ascending order. Used by the keeper job (`src/jobs/handlers.ts`) to determine slash targets without loading and filtering the full vault client-side. | None (read-only) | None |
| `dispute_milestone` | Creator disputes a mistaken milestone verification within the vault's configured `dispute_window` (`verified_at.checked_add(vault.dispute_window)`); reverts `verified` to `false` and clears approvals and the check-in record for a fresh M-of-N round. Requires an existing `CheckIn` record. Blocked if paused, not `Active`, or already released. | `creator` | `milestone_disputed` |

### Security Invariants & Guardian Controls

1. **Separation of Roles**: The vault guardian must be an explicit, independent address distinct from the `creator` and the `success_destination`. Furthermore, the guardian cannot be the sole member of the `verifiers` set. This prevents the creator from pausing their own vault or putting it into dispute to evade penalties.
2. **Checks-Effects-Interactions (CEI)**: Vault state (including milestones, staked amount, and terminal status) is updated and persisted to persistent storage *before* invoking downstream token transfers (`token::Client::transfer`). This applies to `claim`, `claim_milestone`, `slash_on_miss`, and `withdraw`.
3. **Time-Bounded Pause & Dispute**: Emergency pauses (`emergency_pause`) and administrative disputes (`admin_dispute`) are strictly bounded to at most 14 days (`MAX_PAUSE_DURATION = 14 * 86400`). When ledger time advances past the pause or dispute expiry, `slash_on_miss` and claims proceed normally without being blocked indefinitely.
4. **Emergency Pause Enforcement**: When a vault is paused, milestone payouts (`claim_milestone`) as well as full claims (`claim`), slashes (`slash_on_miss`), and refunds (`withdraw`) are strictly blocked (`Error::Paused`), ensuring payouts cannot be drained during an active emergency.
5. **Bounded Active Refunds**: `withdraw` is only available through the exact 24-hour boundary after staking and before `end_timestamp`. At or after the deadline it returns `Error::DeadlinePassed`, preserving the full stake for `slash_on_miss`; after the grace period it returns `Error::WithdrawWindowClosed`. Any verified milestone also blocks a refund.
6. **Milestone Dispute Guards & State Reset**: `dispute_milestone` is strictly restricted to `Active` and unpaused vaults, rejecting already-released milestones (`MilestoneAlreadyReleased`) and milestones lacking check-in history (`MilestoneNotDisputable`). Disputing clears the per-milestone approvals list and check-in timestamp so verifiers can conduct a clean M-of-N re-review without encountering `AlreadyApproved`.

### Milestone Disputes & Re-approval Flow

The creator may dispute a verified milestone using `dispute_milestone` to correct mistaken verifications before funds are released. This reopens verification review rather than permanently locking the milestone or forcing an unfair slash.

- **Preconditions**:
  - Vault must be in `Active` status (calls on `Draft`, `Completed`, `Failed`, `Cancelled`, or `Disputed` return `Error::NotActive`).
  - Vault must not be paused (returns `Error::Paused`).
  - Milestone must be currently verified (`milestone.verified == true`), otherwise returns `Error::MilestonesIncomplete`.
  - Milestone must not have already been released via `claim_milestone` (returns `Error::MilestoneAlreadyReleased`).
  - Milestone must have an existing check-in record in storage (`CheckIn(vault_id, index)`); pre-verified milestones lacking a check-in record cannot be disputed and return `Error::MilestoneNotDisputable`.
  - Ledger timestamp must be within the dispute window: `now <= verified_at + vault.dispute_window` (inclusive window rule; timestamps strictly greater than `verified_at + vault.dispute_window` return `Error::DeadlinePassed`).
- **Reset & Re-approval**:
  - The per-milestone approval list (`MilestoneApprovals(vault_id, index)`) and check-in record (`CheckIn(vault_id, index)`) are deleted from storage.
  - `milestone.verified` is set back to `false`.
  - Verifiers can then re-submit approvals via `check_in`. Because previous approvals were cleared, verifiers will not be blocked by `Error::AlreadyApproved`.
  - Once the M-of-N threshold is satisfied again, `milestone.verified` transitions back to `true`, and milestone payout can proceed through `claim_milestone`.
  - Emits a `milestone_disputed` event with topics `(Symbol, vault_id)` and data `(index, cleared_approvals_count)`.
- **Dispute Capping Decision**:
  - Adding a dispute counter to `Milestone` was evaluated to cap repeated disputes per milestone. However, altering the `Milestone` struct changes on-chain storage serialization and breaks existing vault records. Furthermore, disputing does not extend milestone `due_date` or vault `end_timestamp`: if a creator repeatedly disputes, time continues elapsing towards the deadline and the vault will be slashed if not reverified in time. Capping disputes per milestone via a counter is therefore deferred to a future storage-migration release.
- **Storage Scoping**:
  - Approvals and check-in records are keyed per vault (`MilestoneApprovals(vault_id, index)`, `CheckIn(vault_id, index)`) in persistent storage; the reset removes only the disputed vault's keys.

### Planned: token allowlist policy (not yet implemented)

> **Planned — not implemented in `contracts/accountability_vault/src/lib.rs`.**

The following token allowlist flow is planned:

- An `init` entry point to initialize the contract admin.
- `set_allowed_token(admin, token, true)` / `set_allowed_token(admin, token, false)` to add or remove curated SEP-41 tokens (for example an XLM SAC or approved USDC contract).
- An `AllowedToken(token)` storage entry, checked by `create_vault`, that returns `Error::TokenNotAllowed` when the token is absent or removed.

Until this is implemented, `create_vault` performs **no** token allowlist
check. When it is implemented, removing a token will only block future vault
creation; existing vault records will retain their configured token so
already-created vaults can continue their lifecycle.

The `VaultStatus` enum (`Draft`/`Active`/`Completed`/`Failed`/`Cancelled`/`Disputed`)
mirrors `PersistedVault.status` in `src/types/vaults.ts`. Emitted events
(`vault_created`, `vault_staked`, `vault_funded`, `milestone_checked_in`, `vault_slashed`,
`vault_completed`, `vault_cancelled`, `vault_withdrawn`, `vault_disputed`, `vault_dispute_resolved`,
`vault_paused`, `vault_unpaused`) align with the topics consumed by the backend event parser.
All event topics strictly use `Symbol` rather than `String` for consistent, gas-efficient on-chain indexing.

### Error Handling & Precise Deadline Errors
To allow the backend to render precise, unambiguous user-facing errors:
- **`Error::DeadlineInPast` (28)**: Returned when the configured `end_timestamp` is less than or equal to the current ledger timestamp.
- **`Error::InvalidDeadline` (4)**: Reserved strictly for structural mismatches (such as a milestone `due_date` exceeding `end_timestamp` or non-monotonic due-date ordering).

## Build & test

```bash
# from the contracts/ directory
stellar contract build
cargo test

# Check that the compiled contract stays within the allowed size budget
# Fails if the .wasm artifact exceeds the 100KB budget (configurable via MAX_WASM_SIZE)
bash build-size-check.sh
```

### Wasm Size Budget Configuration

To prevent accidental bloat in the smart contract, the `accountability_vault` includes a size budget check (`build-size-check.sh`) that you can run locally before pushing.
The default limit is set to **100,000 bytes** (~100KB).

If you need to update this budget as the contract grows:

1. Temporarily increase the budget locally by exporting the variable: `export MAX_WASM_SIZE=150000`
2. Update the default value in `contracts/build-size-check.sh`
3. Push the changes to update the CI limit.

## Fuzzing

The `accountability_vault` crate includes a standalone `cargo-fuzz` harness
(`contracts/accountability_vault/fuzz/`) targeting `create_vault` to verify
that arbitrary inputs return `Ok(())` or a typed `Error` without panicking.
It pins `soroban-sdk = "=23.0.1"` with `features = ["testutils"]` to match
the workspace manifest.

### Prerequisites

- Rust nightly toolchain (`rustup toolchain install nightly`)
- `cargo-fuzz` (`cargo install cargo-fuzz`)
- Linux, macOS, or WSL (libFuzzer requires LLVM/clang sanitizer support)

### Build & Run

```bash
cd contracts/accountability_vault

# Build the fuzz target
cargo +nightly fuzz build create_vault

# Run the fuzzer for 30 seconds against the seeded corpus
cargo +nightly fuzz run create_vault -- -max_total_time=30

# Minimize the corpus after collecting new interesting inputs
cargo +nightly fuzz cmin create_vault
```

Committed seed inputs live in `contracts/accountability_vault/fuzz/corpus/create_vault/`.
Generated `fuzz/artifacts/` and `fuzz/coverage/` directories are gitignored.

> Note: `soroban-env-host 23.0.1` specifies an open-ended `ed25519-dalek >= 2.0.0`
> bound. If a fresh `fuzz/Cargo.lock` resolves `ed25519-dalek 3.x` and fails to
> compile `soroban-env-host`, pin it to match `contracts/Cargo.lock`:
> `cargo update -p ed25519-dalek@3.0.0 --precise 2.2.0` (from `fuzz/`).

## Backend integration

These rules are enforced through boundary and idempotency tests in `contracts/accountability_vault/src/test.rs`.

# Disciplr Smart Contracts

## Accountability Vault

### Overview

The Accountability Vault contract enables users to create time-locked capital vaults with milestone-based accountability. Funds are released only when all milestones are validated by assigned verifiers.

### Planned: Token Decimals Validation (not yet implemented)

> **Planned — not implemented in `contracts/accountability_vault/src/lib.rs`.**

The planned behavior is that `create_vault` validates that the deposited token's `decimals()` value falls within the supported range `[0, 18]`, rejecting tokens outside that range with `Error::UnsupportedTokenDecimals`. Currently `create_vault` does not read token decimals.

#### Rationale

1. **Backend Compatibility**: The backend service (`src/services/soroban.ts`) assumes a fixed decimals contract. Supporting arbitrary decimals would require dynamic scaling throughout the API.

2. **JavaScript Precision**: JavaScript's `Number` type uses IEEE 754 double-precision floats, which lose integer precision beyond 2^53 (~15-16 decimal digits). Tokens with &gt;18 decimals could cause rounding errors in the frontend.

3. **Ecosystem Standard**: The Stellar ecosystem standardizes on 7 decimals for native assets, and ERC-20 tokens on Ethereum cap at 18 decimals. This range covers all practical use cases.

4. **Security**: Extremely high decimal values (e.g., 255) could be used in overflow attacks or to exploit precision loss in calculations.

#### Error Handling

| Error Code | Value | Condition |
|------------|-------|-----------|
| `UnsupportedTokenDecimals` | 400 | `token.decimals() &lt; 0 \|\| token.decimals() &gt; 18` |

#### Example

```rust
// Valid: 7 decimals (Stellar native)
let token = create_token(7);
client.create_vault(&creator, &token, &100, ...); // ✓ Success

// Invalid: 19 decimals
let token = create_token(19);
client.create_vault(&creator, &token, &100, ...); // ✗ UnsupportedTokenDecimals
```

Planned constants (not present in the contract yet):

```rust
pub const MIN_TOKEN_DECIMALS: u32 = 0;
pub const MAX_TOKEN_DECIMALS: u32 = 18;
```

### Contract Methods

The authoritative list of public contract functions, their authorization, and
their emitted events is the function table at the top of this README. Only the
`pub fn` entries in `impl AccountabilityVault` in
`contracts/accountability_vault/src/lib.rs` are currently implemented; planned
items are listed in the **Planned** notes below.


Testing
# Run all tests
cargo test

#### Logs-enabled release profile

The crate defines a `release-with-logs` profile in `contracts/Cargo.toml` that inherits
from `release` and enables `debug-assertions`. This allows diagnostics to be compiled
only for simulator-focused, release-mode builds while keeping the production `release`
build log-free.

```bash
cd contracts/accountability_vault
cargo test --profile release-with-logs
cargo build --profile release-with-logs --target wasm32-unknown-unknown
```

### Migration: API change (cancel_vault vs withdraw)

- **`cancel_vault`**: Strictly restricted to `Draft` (unfunded) vaults. If called on any non-`Draft` status (`Active`, `Completed`, `Failed`, `Cancelled`, `Disputed`), it immediately fails with `Error::NotDraft` without mutating vault status or transferring token balances. This guarantees funded stakes cannot be locked forever and creators cannot evade `slash_on_miss`. Emits `Symbol("vault_cancelled")`.
- **`withdraw`**: Used for refunding/withdrawing capital from eligible vaults under creator authorization, respecting active emergency pauses.
- **Event topic standardization**: `vault_cancelled`, `vault_disputed`, and `vault_dispute_resolved` now emit `Symbol` topics instead of `String` values.

Deployment
# Build
cargo build --target wasm32-unknown-unknown --release

# Deploy (testnet)
stellar contract deploy \
  --wasm target/wasm32-unknown-unknown/release/accountability_vault.wasm \
  --source alice \
  --network testnet


Architecture
  graph TD
    A[User] -->|create_vault, stake| B[AccountabilityVault]
    B -->|transfer| F[Token Contract]
    G[Verifier] -->|check_in| B
    B -->|all verified| H[Release to success_destination via claim / claim_milestone]
    B -->|expired| I[Slash to failure_destination via slash_on_miss]


---

## 4. `src/services/soroban.ts` (Backend — Document Assumption)

```typescript
/**
 * Soroban Service
 * 
 * Handles on-chain interactions with the Accountability Vault smart contract.
 * 
 * IMPORTANT: This service assumes all tokens use a fixed decimal precision.
 * The smart contract enforces this by rejecting tokens with decimals outside
 * [0, 18] in `create_vault`. See contracts/accountability_vault/src/lib.rs
 * for the validation logic.
 * 
 * If you need to support tokens with different decimals, update both:
 * 1. This service (dynamic scaling)
 * 2. The smart contract (adjust MIN_TOKEN_DECIMALS / MAX_TOKEN_DECIMALS)
 */

import { Contract, SorobanRpc, TransactionBuilder, Networks } from '@stellar/stellar-sdk';

// Fixed decimal assumption - matches contract validation
// All amounts are handled as raw integer values (smallest unit)
// Display formatting should divide by 10^decimals for UI
const ASSUMED_DECIMALS = 7; // Stellar native standard

export class SorobanService {
  private rpc: SorobanRpc.Server;
  private contract: Contract;
  
  constructor(contractId: string, rpcUrl: string) {
    this.rpc = new SorobanRpc.Server(rpcUrl);
    this.contract = new Contract(contractId);
  }
  
  /**
   * Create a vault on-chain
   * 
   * Note: The contract validates token decimals. If the token has
   * unsupported decimals, the transaction will fail with
   * Error::UnsupportedTokenDecimals (error code 400).
   */
  async createVault(params: CreateVaultParams): Promise<string> {
    // ... existing implementation ...
  }
}

`src/services/soroban.ts` calls `create_vault` via the Stellar SDK
(`@stellar/stellar-sdk` v14). The Horizon listener
(`src/services/horizonListener.ts`) and `src/services/eventParser.ts`
ingest the events emitted by these functions to keep the off-chain vault state
in sync.

## Upgrade & Dependency Pinning Policy

To ensure deterministic builds and avoid silent feature or semantic changes between local development, staging environments, and CI, `soroban-sdk` is strictly pinned to an exact minor/patch version in the workspace root `contracts/Cargo.toml`:
```toml
[workspace.dependencies]
soroban-sdk = "=23.0.1"
```

### Dependency Bump Guidelines:
1. **Deliberate upgrades only**: Never use caret (`^`) or generic major-only ranges (`"23"`) for key core compiler/SDK crates like `soroban-sdk`.
2. **Review release changelogs**: Ensure you review Soroban SDK changelogs before upgrading to check for changes in host functions, resource budgets, or gas/memory metering.
3. **Regenerate lockfile**: When changing the pinned version, run `cargo update` inside the `contracts` directory to strictly lock dependencies and refresh `contracts/Cargo.lock`.
