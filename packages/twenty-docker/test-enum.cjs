const { Client } = require('pg');

async function run() {
  const c = new Client({ connectionString: 'postgres://postgres:postgres@db:5432/default' });
  await c.connect();

  const ws = (await c.query(`SELECT id, "databaseSchema" FROM core.workspace WHERE "deletedAt" IS NULL`)).rows[0];
  const schema = ws.databaseSchema;

  try {
    await c.query(`ALTER TYPE ${schema}."task_status_enum" ADD VALUE IF NOT EXISTS 'PENDING'`);
    console.log('Added PENDING');
  } catch (e) {
    console.log('Error adding PENDING:', e.message);
  }

  try {
    await c.query(`ALTER TYPE ${schema}."task_status_enum" ADD VALUE IF NOT EXISTS 'COMPLETED'`);
    console.log('Added COMPLETED');
  } catch (e) {
    console.log('Error adding COMPLETED:', e.message);
  }

  try {
    await c.query(`ALTER TYPE ${schema}."task_status_enum" ADD VALUE IF NOT EXISTS 'CANCELLED'`);
    console.log('Added CANCELLED');
  } catch (e) {
    console.log('Error adding CANCELLED:', e.message);
  }

  const res = await c.query(`
    SELECT e.enumlabel 
    FROM pg_enum e 
    JOIN pg_type t ON t.oid = e.enumtypid 
    JOIN pg_namespace n ON n.oid = t.typnamespace 
    WHERE t.typname = 'task_status_enum' AND n.nspname = $1
  `, [schema]);
  console.log('task_status_enum labels:', res.rows.map(r => r.enumlabel));

  await c.end();
}

run().catch(console.error);

