// State needed to ingest dispute and release events into vault state:
// - vaults.status accepts 'disputed' (VaultStatus::Disputed on chain).
// - milestones tracks verified/verified_at (cleared by milestone_disputed)
//   and released/released_amount (set by verified_released).
// - milestone_approvals rows are marked superseded when a milestone is
//   disputed so the verification round can start again.

exports.config = { transaction: false }

async function columnExists(knex, table, column) {
  const { rows } = await knex.raw(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ? AND column_name = ?`,
    [table, column],
  )
  return rows.length > 0
}

exports.up = async function up(knex) {
  await knex.raw("ALTER TYPE vault_status ADD VALUE IF NOT EXISTS 'disputed'")

  if (await knex.schema.hasTable('milestones')) {
    if (!(await columnExists(knex, 'milestones', 'verified'))) {
      await knex.raw('ALTER TABLE milestones ADD COLUMN verified boolean NOT NULL DEFAULT false')
    }
    if (!(await columnExists(knex, 'milestones', 'verified_at'))) {
      await knex.raw('ALTER TABLE milestones ADD COLUMN verified_at timestamptz')
    }
    if (!(await columnExists(knex, 'milestones', 'released'))) {
      await knex.raw('ALTER TABLE milestones ADD COLUMN released boolean NOT NULL DEFAULT false')
    }
    if (!(await columnExists(knex, 'milestones', 'released_amount'))) {
      await knex.raw('ALTER TABLE milestones ADD COLUMN released_amount numeric(36,7) NOT NULL DEFAULT 0')
    }
  }

  if (await knex.schema.hasTable('milestone_approvals')) {
    if (!(await columnExists(knex, 'milestone_approvals', 'superseded'))) {
      await knex.raw('ALTER TABLE milestone_approvals ADD COLUMN superseded boolean NOT NULL DEFAULT false')
    }
    if (!(await columnExists(knex, 'milestone_approvals', 'superseded_at'))) {
      await knex.raw('ALTER TABLE milestone_approvals ADD COLUMN superseded_at timestamptz')
    }
  }
}

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('milestone_approvals')) {
    if (await columnExists(knex, 'milestone_approvals', 'superseded_at')) {
      await knex.raw('ALTER TABLE milestone_approvals DROP COLUMN IF EXISTS superseded_at')
    }
    if (await columnExists(knex, 'milestone_approvals', 'superseded')) {
      await knex.raw('ALTER TABLE milestone_approvals DROP COLUMN IF EXISTS superseded')
    }
  }
  if (await knex.schema.hasTable('milestones')) {
    for (const column of ['released_amount', 'released', 'verified_at', 'verified']) {
      if (await columnExists(knex, 'milestones', column)) {
        await knex.raw(`ALTER TABLE milestones DROP COLUMN IF EXISTS ${column}`)
      }
    }
  }
  // Removing an enum value is destructive and PostgreSQL cannot do it in
  // place; 'disputed' stays so rollback never deletes rows that use it.
}
