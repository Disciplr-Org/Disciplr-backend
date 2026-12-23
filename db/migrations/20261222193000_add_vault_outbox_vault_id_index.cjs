/**
 * Migration: add expression index on vault_outbox((payload->'data'->>'vaultId'), created_at)
 * to support indexed lookups for replayForVault (POST /api/admin/vaults/:id/replay-events).
 */
exports.up = async function up(knex) {
  await knex.raw(`
    CREATE INDEX IF NOT EXISTS idx_vault_outbox_vault_id_created_at
    ON vault_outbox ((payload->'data'->>'vaultId'), created_at)
  `)
}

exports.down = async function down(knex) {
  await knex.raw(`
    DROP INDEX IF EXISTS idx_vault_outbox_vault_id_created_at
  `)
}
