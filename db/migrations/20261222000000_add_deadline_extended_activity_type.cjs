const TYPES = ['create', 'validate', 'release', 'redirect', 'stake', 'evidence', 'deadline_extended']

async function replaceTypeCheck(knex, values) {
  const types = values.map((value) => `'${value}'`).join(', ')
  await knex.raw('ALTER TABLE activity_log DROP CONSTRAINT IF EXISTS ck_activity_log_type')
  await knex.raw(`ALTER TABLE activity_log ADD CONSTRAINT ck_activity_log_type CHECK (type IN (${types}))`)
}

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('activity_log')) await replaceTypeCheck(knex, TYPES)
}

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('activity_log')) await replaceTypeCheck(knex, TYPES.filter((type) => type !== 'deadline_extended'))
}
