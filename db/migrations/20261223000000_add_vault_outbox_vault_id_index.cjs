// Index vault_outbox lookups by payload vaultId (with created_at ordering)
// used by replayForVault for POST /api/admin/vaults/:id/replay-events.
// The index builds outside a transaction so concurrent writes are not blocked.
exports.config = { transaction: false }

exports.up = async function up(knex) {
  await knex.raw(
    "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_vault_outbox_vault_id_created_at ON vault_outbox ((payload->'data'->>'vaultId'), created_at)",
  )
}

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX IF EXISTS idx_vault_outbox_vault_id_created_at')
}
