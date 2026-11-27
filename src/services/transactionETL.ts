import { Horizon } from '@stellar/stellar-sdk'
import type { Transaction, HorizonOperation, ETLConfig, VaultReference } from '../types/transactions.js'
import db from '../db/index.js'
import { getSorobanConfig, getSorobanClient, type OnChainVaultState } from './soroban.js'
import { logVaultDriftAnomaly } from '../security/abuse-monitor.js'
import { CheckpointStore } from './checkpointStore.js'

/** Strict UUID v4 regex — also matches vault_<uuid> topic format. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const extractVaultId = (topic: string): string | null => {
  if (topic.startsWith('vault_')) {
    const candidate = topic.slice('vault_'.length)
    return UUID_RE.test(candidate) ? candidate : null
  }
  return UUID_RE.test(topic) ? topic : null
}

const logETL = (level: 'info' | 'warn' | 'error', event: string, data: Record<string, unknown> = {}): void => {
  const entry = {
    level,
    service: 'disciplr-backend',
    component: 'transactionETL',
    event,
    ts: new Date().toISOString(),
    ...data,
  }
  if (level === 'error') {
    console.error(JSON.stringify(entry))
  } else {
    console.log(JSON.stringify(entry))
  }
}

const ETL_CHECKPOINT_KEY = '__TRANSACTION_ETL_GLOBAL__'

export class TransactionETLService {
  private server: Horizon.Server
  private config: ETLConfig
  private readonly STELLAR_EXPLORER_BASE = 'https://stellar.expert/explorer/public/tx'
  /** Running count of event-lookup failures for the current ETL run. */
  eventLookupErrors = 0

  constructor(config: ETLConfig) {
    this.config = config
    this.server = new Horizon.Server(config.horizonUrl)
    this.eventLookupErrors = 0
  }

  /**
   * Run the full ETL process - backfill and incremental sync.
   * Pass an AbortSignal to allow the caller to cancel a long-running run.
   * The optional batchId identifies the scheduler tick that triggered the
   * run so retries of the same tick can be correlated in logs.
   */
  async runETL(signal?: AbortSignal, batchId?: string): Promise<void> {
    TransactionETLService.checkAbort(signal)
    this.eventLookupErrors = 0
    console.log(
      `Starting Transaction ETL process...${batchId ? ` (batch ${batchId})` : ''}`,
    )

    try {
      // Run backfill if configured
      if (this.config.backfillFrom) {
        await this.backfillHistoricalTransactions(signal)
      }

      TransactionETLService.checkAbort(signal)

      // Run incremental sync
      await this.incrementalSync(signal)

      console.log('ETL process completed successfully')
      if (this.eventLookupErrors > 0) {
        logETL('warn', 'etl.completed_with_event_lookup_errors', {
          eventLookupErrors: this.eventLookupErrors,
        })
      }
    } catch (error) {
      if (TransactionETLService.isAbortError(error)) {
        console.log('ETL process aborted')
        throw error
      }
      console.error('ETL process failed:', error)
      throw error
    }
  }

  /**
   * Backfill historical transactions from a date range
   */
  async backfillHistoricalTransactions(signal?: AbortSignal): Promise<void> {
    console.log(`Starting backfill from ${this.config.backfillFrom} to ${this.config.backfillTo}`)

    const from = this.config.backfillFrom!
    const to = this.config.backfillTo || new Date()

    // Get all vaults for the period
    const vaults = await this.getVaultsInDateRange(from, to)

    for (const vault of vaults) {
      TransactionETLService.checkAbort(signal)
      await this.processVaultTransactions(vault, from, to)
    }
  }

  /**
   * Incremental sync using cursor-based pagination
   */
  async incrementalSync(signal?: AbortSignal): Promise<void> {
    console.log('Starting incremental sync...')

    let cursor = this.config.cursor || await this.getLastProcessedCursor()
    let lastLedger = 0
    let hasMore = true
    let processedCount = 0

    while (hasMore && processedCount < this.config.batchSize) {
      TransactionETLService.checkAbort(signal)

      try {
        const operations = await this.fetchHorizonOperations(cursor)

        if (operations.length === 0) {
          hasMore = false
          break
        }

        const vaultTransactions = await this.filterAndTransformOperations(operations)

        if (vaultTransactions.length > 0) {
          await this.saveTransactions(vaultTransactions)
        }

        // Update cursor to the last operation's ID
        const lastOp = operations[operations.length - 1]
        cursor = lastOp.id
        lastLedger = lastOp.ledger
        processedCount += operations.length

        console.log(`Processed ${processedCount} operations...`)

      } catch (error) {
        if (TransactionETLService.isAbortError(error)) {
          throw error
        }
        console.error(`Error processing batch at cursor ${cursor}:`, error)
        break
      }
    }
    
    // Save the last cursor for next run
    if (cursor) {
      await this.saveLastProcessedCursor(cursor, lastLedger)
    }
  }

  /**
   * Fetch operations from Stellar Horizon API
   */
  private async fetchHorizonOperations(cursor?: string): Promise<HorizonOperation[]> {
    try {
      let builder = this.server.operations()
        .order('asc')
        .limit(this.config.batchSize)
      
      if (cursor) {
        builder = builder.cursor(cursor)
      }
      
      const response = await builder.call()
      return response.records.map((record) => this.transformHorizonOperation(record))
    } catch (error) {
      console.error('Error fetching Horizon operations:', error)
      throw error
    }
  }

  /**
   * Transform Horizon operation response to our interface
   */
  private transformHorizonOperation(record: any): HorizonOperation {
    return {
      id: record.id,
      type: record.type,
      transaction_hash: record.transaction_hash,
      created_at: record.created_at,
      transaction_successful: record.transaction_successful,
      source_account: record.source_account,
      amount: record.amount,
      asset_code: record.asset_code,
      asset_type: record.asset_type,
      from: record.from || record.source_account,
      to: record.to,
      name: record.name,
      value: record.value,
      ledger: record.ledger,
      fee_paid: record.fee_paid,
      memo: record.memo,
      memo_type: record.memo_type
    }
  }

  /**
   * Filter operations to only vault-related ones and transform to transactions
   */
  private async filterAndTransformOperations(operations: HorizonOperation[]): Promise<Transaction[]> {
    const transactions: Transaction[] = []
    
    for (const operation of operations) {
      if (!operation.transaction_successful) {
        continue // Skip failed transactions
      }
      
      const vaultReference = await this.findVaultForOperation(operation)
      if (!vaultReference) {
        continue // Skip operations not related to vaults
      }
      
      const transaction = await this.transformOperationToTransaction(operation, vaultReference)
      if (transaction) {
        transactions.push(transaction)
      }
    }
    
    return transactions
  }

  /**
   * Find which vault an operation belongs to
   */
  private async findVaultForOperation(operation: HorizonOperation): Promise<VaultReference | null> {
    try {
      // Strategy 1: Check memo for vault ID
      if (operation.memo && operation.memo_type === 'text') {
        const vault = await this.getVaultById(operation.memo)
        if (vault) return vault
      }
      
      // Strategy 2: Check manage_data operations for vault metadata
      if (operation.type === 'manage_data' && operation.name?.startsWith('vault_')) {
        const vaultId = operation.name.replace('vault_', '')
        const vault = await this.getVaultById(vaultId)
        if (vault) return vault
      }
      
      // Strategy 3: Check payment operations to/from vault-related accounts
      if (operation.type === 'payment') {
        const vault = await this.findVaultByAccounts(operation.from!, operation.to!)
        if (vault) return vault
      }

      // Strategy 4: Check Soroban events for vault ID
      const vaultFromEvents = await this.findVaultFromEvents(operation.transaction_hash)
      if (vaultFromEvents) return vaultFromEvents
      
      return null
    } catch (error) {
      console.error('Error finding vault for operation:', error)
      return null
    }
  }

  /**
   * Find vault ID from Soroban events in a transaction.
   *
   * Topic matching is strict: a topic must be either a bare UUID or the
   * `vault_<uuid>` form. Heuristic 36-char-with-hyphen matching previously
   * mis-attributed non-vault topics to vaults.
   *
   * Lookup failures are logged (with txHash) and counted in the ETL error
   * stats, but do not throw — the no-throw contract is preserved so a single
   * Horizon event failure cannot abort the whole ETL run.
   */
  private async findVaultFromEvents(txHash: string): Promise<VaultReference | null> {
    try {
      // Use type assertion to bypass potential SDK type missing methods for Horizon events
      const events = await (this.server as any).events()
        .forTransaction(txHash)
        .call()

      for (const event of events.records) {
        // Vault ID is usually in the first topic or in the value for vault-related events
        for (const topic of event.topic) {
          if (typeof topic !== 'string') continue
          const vaultId = extractVaultId(topic)
          if (!vaultId) continue
          const vault = await this.getVaultById(vaultId)
          if (vault) return vault
        }
      }
      return null
    } catch (error) {
      this.eventLookupErrors += 1
      logETL('error', 'etl.events_lookup_failed', {
        txHash,
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      // Keep the no-throw contract: a single event lookup failure must not
      // abort the ETL run, but it is now visible in logs and error counts.
      return null
    }
  }

  /**
   * Transform a Horizon operation to a Transaction record
   */
  private async transformOperationToTransaction(
    operation: HorizonOperation, 
    vault: VaultReference
  ): Promise<Transaction | null> {
    try {
      const type = this.mapOperationToTransactionType(operation)
      if (!type) return null
      
      return {
        id: crypto.randomUUID(),
        user_id: vault.user_id,
        vault_id: vault.id,
        tx_hash: operation.transaction_hash,
        type,
        amount: operation.amount || '0',
        asset_code: operation.asset_type === 'native' ? null : (operation.asset_code ?? null),
        from_account: operation.from || operation.source_account,
        to_account: operation.to || vault.success_destination,
        memo: operation.memo || null,
        created_at: new Date(),
        stellar_ledger: operation.ledger,
        stellar_timestamp: new Date(operation.created_at),
        explorer_url: `${this.STELLAR_EXPLORER_BASE}/${operation.transaction_hash}`
      }
    } catch (error) {
      console.error('Error transforming operation to transaction:', error)
      return null
    }
  }

  /**
   * Map Horizon operation types to our transaction types
   */
  private mapOperationToTransactionType(operation: HorizonOperation): Transaction['type'] | null {
    switch (operation.type) {
      case 'create_account':
        return 'creation'
      case 'payment':
        // Determine payment type based on direction and accounts
        if (operation.to?.includes('verifier')) return 'validation'
        if (operation.to?.includes('success')) return 'release'
        if (operation.to?.includes('failure')) return 'redirect'
        return 'release' // Default to release for payments
      case 'manage_data':
        if (operation.name?.includes('cancel')) return 'cancel'
        if (operation.name?.includes('redirect')) return 'redirect'
        return 'validation' // Default for manage_data
      default:
        return null
    }
  }

  /**
   * Save transactions to database with deduplication
   */
  private async saveTransactions(transactions: Transaction[]): Promise<void> {
    const trx = await db.transaction()
    
    try {
      for (const transaction of transactions) {
        // Check if transaction already exists
        const existing = await trx('transactions')
          .where('tx_hash', transaction.tx_hash)
          .first()
        
        if (!existing) {
          await trx('transactions').insert({
            id: transaction.id,
            user_id: transaction.user_id,
            vault_id: transaction.vault_id,
            tx_hash: transaction.tx_hash,
            type: transaction.type,
            amount: transaction.amount,
            asset_code: transaction.asset_code,
            from_account: transaction.from_account,
            to_account: transaction.to_account,
            memo: transaction.memo,
            created_at: transaction.created_at,
            stellar_ledger: transaction.stellar_ledger,
            stellar_timestamp: transaction.stellar_timestamp,
            explorer_url: transaction.explorer_url
          })
        }
      }
      
      await trx.commit()
      console.log(`Saved ${transactions.length} new transactions`)
    } catch (error) {
      await trx.rollback()
      console.error('Error saving transactions:', error)
      throw error
    }
  }

  // Helper methods for database queries
  private async getVaultsInDateRange(from: Date, to: Date): Promise<VaultReference[]> {
    return await db('vaults')
      .where('created_at', '>=', from)
      .where('created_at', '<=', to)
      .select('id', 'user_id', 'creator', 'verifier', 'success_destination', 'failure_destination')
  }

  private async getVaultById(vaultId: string): Promise<VaultReference | null> {
    return await db('vaults')
      .where('id', vaultId)
      .first()
  }

  private async findVaultByAccounts(fromAccount: string, toAccount: string): Promise<VaultReference | null> {
    return await db('vaults')
      .where(function() {
        this.where('creator', fromAccount)
          .orWhere('creator', toAccount)
          .orWhere('verifier', fromAccount)
          .orWhere('verifier', toAccount)
          .orWhere('success_destination', fromAccount)
          .orWhere('success_destination', toAccount)
          .orWhere('failure_destination', fromAccount)
          .orWhere('failure_destination', toAccount)
      })
      .first()
  }

  private async getLastProcessedCursor(): Promise<string | undefined> {
    const store = new CheckpointStore(db)
    const checkpoint = await store.getCheckpoint(ETL_CHECKPOINT_KEY)
    return checkpoint?.lastPagingToken ?? undefined
  }

  private async saveLastProcessedCursor(cursor: string, lastLedger: number): Promise<void> {
    console.log(`Saving cursor: ${cursor} at ledger ${lastLedger}`)
    const store = new CheckpointStore(db)
    // We use resetCheckpoint to forcefully update the cursor without strict monotonic lastLedger checks
    await store.resetCheckpoint(ETL_CHECKPOINT_KEY, lastLedger, cursor)
  }

  // ---------------------------------------------------------------------------
  // Abort helpers
  // ---------------------------------------------------------------------------

  private static checkAbort(signal?: AbortSignal): void {
    if (signal?.aborted === true) {
      const err = new Error('ETL run aborted')
      err.name = 'AbortError'
      throw err
    }
  }

  static isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError'
  }

  private async processVaultTransactions(vault: VaultReference, from: Date, to: Date): Promise<void> {
    console.log(`Processing transactions for vault ${vault.id}`)
    
    // Get operations for vault's accounts in the date range
    const accounts = [
      vault.creator,
      vault.verifier,
      vault.success_destination,
      vault.failure_destination
    ].filter(Boolean)
    
    for (const account of accounts) {
      await this.processAccountTransactions(account, vault, from, to)
    }
  }

  private async processAccountTransactions(
    account: string, 
    vault: VaultReference, 
    from: Date, 
    to: Date
  ): Promise<void> {
    try {
      let operations = await this.server
        .operations()
        .forAccount(account)
        .order('asc')
        .limit(this.config.batchSize)
        .call()
      
      const vaultOperations = operations.records
        .filter(op => new Date(op.created_at) >= from && new Date(op.created_at) <= to)
        .map((record) => this.transformHorizonOperation(record))
      
      const transactions = await this.filterAndTransformOperations(vaultOperations)
      
      if (transactions.length > 0) {
        await this.saveTransactions(transactions)
      }
      
    } catch (error) {
      console.error(`Error processing account ${account}:`, error)
    }
  }

  /**
   * Reconcile persisted vault state with on-chain state to detect drift.
   * This is a batched, bounded operation that compares vault status and key fields.
   * Drift is reported via structured logs, not auto-corrected.
   */
  async reconcileVaults(options?: {
    batchSize?: number
    vaultIds?: string[]
    signal?: AbortSignal
  }): Promise<{
    totalVaults: number
    checked: number
    driftDetected: number
    missingOnChain: number
    errors: number
    driftedVaults: any[]
  }> {
    const config = getSorobanConfig()

    if (!config) {
      console.log('Soroban not configured, skipping vault reconciliation')
      return {
        totalVaults: 0,
        checked: 0,
        driftDetected: 0,
        missingOnChain: 0,
        errors: 0,
        driftedVaults: [],
      }
    }

    const batchSize = options?.batchSize || 50
    const signal = options?.signal
    const soroban = getSorobanClient()

    console.log('Starting vault state reconciliation...')

    const result = {
      totalVaults: 0,
      checked: 0,
      driftDetected: 0,
      missingOnChain: 0,
      errors: 0,
      driftedVaults: [] as any[],
    }

    try {
      // Get vaults to reconcile
      let vaultsQuery = db('vaults')
        .select('id', 'status', 'amount', 'verifier', 'success_destination', 'failure_destination')

      if (options?.vaultIds && options.vaultIds.length > 0) {
        vaultsQuery = vaultsQuery.whereIn('id', options.vaultIds)
      }

      const vaults = await vaultsQuery
      result.totalVaults = vaults.length

      console.log(`Found ${vaults.length} vaults to reconcile`)

      // Process in batches to avoid hammering RPC
      for (let i = 0; i < vaults.length; i += batchSize) {
        TransactionETLService.checkAbort(signal)

        const batch = vaults.slice(i, i + batchSize)
        console.log(`Processing batch ${Math.floor(i / batchSize) + 1}/${Math.ceil(vaults.length / batchSize)}`)

        for (const vault of batch) {
          TransactionETLService.checkAbort(signal)

          try {
            const onChainState = await soroban.getVault(config, vault.id)

            if (!onChainState) {
              // Vault exists in DB but not on-chain
              result.missingOnChain += 1
              logVaultDriftAnomaly('vault_missing_onchain', {
                vaultId: vault.id,
                persistedStatus: vault.status,
              })
              continue
            }

            // Compare key fields
            const driftFields = this.compareVaultStates(vault, onChainState)

            if (driftFields.length > 0) {
              result.driftDetected += 1
              const driftInfo = {
                vaultId: vault.id,
                driftedFields: driftFields,
                persisted: {
                  status: vault.status,
                  amount: vault.amount,
                  verifier: vault.verifier,
                },
                onChain: {
                  status: onChainState.status,
                  amount: onChainState.amount,
                  verifier: onChainState.verifier,
                },
              }
              result.driftedVaults.push(driftInfo)
              logVaultDriftAnomaly('vault_state_drift', driftInfo)
            }

            result.checked += 1
          } catch (error) {
            result.errors += 1
            console.error(`Error reconciling vault ${vault.id}:`, error)
            logVaultDriftAnomaly('vault_reconciliation_error', {
              vaultId: vault.id,
              error: error instanceof Error ? error.message : 'Unknown error',
            })
          }
        }

        // Small delay between batches to avoid rate limiting
        if (i + batchSize < vaults.length) {
          await new Promise(resolve => setTimeout(resolve, 100))
        }
      }

      console.log(`Vault reconciliation completed: ${result.checked}/${result.totalVaults} checked, ${result.driftDetected} drift detected, ${result.missingOnChain} missing on-chain, ${result.errors} errors`)

      return result
    } catch (error) {
      if (TransactionETLService.isAbortError(error)) {
        console.log('Vault reconciliation aborted')
        throw error
      }
      console.error('Vault reconciliation failed:', error)
      throw error
    }
  }

  /**
   * Auto-repairs a drifted vault based on its on-chain state.
   */
  async autoRepairVault(vaultId: string, adminUserId: string): Promise<{ success: boolean; message: string; repairedFields?: string[] }> {
    const config = getSorobanConfig()
    if (!config) {
      return { success: false, message: 'Soroban not configured' }
    }

    const vault = await db('vaults')
      .where('id', vaultId)
      .select('id', 'status', 'amount', 'verifier', 'success_destination', 'failure_destination')
      .first()

    if (!vault) {
      return { success: false, message: 'Vault not found' }
    }

    if (vault.status === 'disputed') {
      return { success: false, message: 'Cannot auto-repair a manual admin dispute/hold state' }
    }

    const onChainState = await getSorobanClient().getVault(config, vaultId)
    if (!onChainState) {
      return { success: false, message: 'Vault missing on-chain' }
    }

    const driftFields = this.compareVaultStates(vault, onChainState)
    if (driftFields.length === 0) {
      return { success: true, message: 'No drift detected' }
    }

    const updates: any = {}
    if (driftFields.includes('status')) updates.status = onChainState.status
    if (driftFields.includes('amount')) updates.amount = onChainState.amount
    if (driftFields.includes('verifier')) updates.verifier = onChainState.verifier

    await db('vaults').where('id', vaultId).update(updates)

    const { createAuditLog } = await import('../lib/audit-logs.js')
    await createAuditLog({
      actor_user_id: adminUserId,
      action: 'admin.vault.auto_repair',
      target_type: 'vault',
      target_id: vaultId,
      metadata: {
        drifted_fields: driftFields,
        previous_state: {
          status: vault.status,
          amount: vault.amount,
          verifier: vault.verifier,
        },
        new_state: updates
      }
    })

    return { success: true, message: 'Vault auto-repaired successfully', repairedFields: driftFields }
  }

  /**
   * Compare persisted vault state with on-chain state and return drifted fields
   */
  private compareVaultStates(
    persisted: {
      id: string
      status: string
      amount: string
      verifier: string
      success_destination: string
      failure_destination: string
    },
    onChain: OnChainVaultState
  ): string[] {
    const drifted: string[] = []

    // Normalize status values for comparison
    const normalizeStatus = (status: string) => status.toLowerCase().replace(/[^a-z]/g, '')
    if (normalizeStatus(persisted.status) !== normalizeStatus(onChain.status)) {
      drifted.push('status')
    }

    // Compare amounts (handle potential string/number differences)
    if (persisted.amount !== onChain.amount) {
      drifted.push('amount')
    }

    // Compare verifier addresses
    if (persisted.verifier !== onChain.verifier) {
      drifted.push('verifier')
    }

    // Compare destination addresses
    if (persisted.success_destination !== onChain.success_destination) {
      drifted.push('success_destination')
    }

    if (persisted.failure_destination !== onChain.failure_destination) {
      drifted.push('failure_destination')
    }

    return drifted
  }
}
