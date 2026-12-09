/**
 * Restore step-up action binding: a nonce issued for a specific destructive
 * action may only be consumed by that action. NULL means "not action-bound".
 */
exports.up = async function up(knex) {
  return knex.raw(`
    ALTER TABLE "step_up_nonces" ADD COLUMN IF NOT EXISTS "action" TEXT NULL;
  `)
}

exports.down = async function down(knex) {
  return knex.raw(`
    ALTER TABLE "step_up_nonces" DROP COLUMN IF EXISTS "action";
  `)
}
